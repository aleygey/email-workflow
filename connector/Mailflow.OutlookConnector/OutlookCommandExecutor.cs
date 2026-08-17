using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace Mailflow.OutlookConnector;

internal sealed class OutlookCommandExecutor
{
    private const string DraftIdProperty = "MailflowDraftId";
    private const string RunIdProperty = "MailflowRunId";
    private const string ContentHashProperty = "MailflowContentHash";
    private const string DraftVersionProperty = "MailflowDraftVersion";
    private const string DraftCreateRequestHashProperty = "MailflowCreateRequestHash";
    private const string DraftUpdateRequestHashProperty = "MailflowUpdateRequestHash";

    private readonly object _session;
    private readonly ConnectorConfiguration _configuration;
    private readonly SendJournal _sendJournal;
    private readonly ConnectorLogger _logger;

    public OutlookCommandExecutor(
        object session,
        ConnectorConfiguration configuration,
        SendJournal sendJournal,
        ConnectorLogger logger)
    {
        _session = session;
        _configuration = configuration;
        _sendJournal = sendJournal;
        _logger = logger;
    }

    public CommandExecutionResult Execute(LeasedCommand command)
    {
        try
        {
            var type = command.Type.Trim().ToLowerInvariant();
            var result = type switch
            {
                "mail.search" or "mail_search" => Search(command.Arguments.DeserializeRequired<MailSearchArguments>()),
                "mail.get" or "mail_get" => Get(command.Arguments.DeserializeRequired<MailGetArguments>()),
                "attachments.list" or "mail.listattachments" or "mail_list_attachments" =>
                    ListAttachments(command.Arguments.DeserializeRequired<MailGetArguments>()),
                "attachment.export" or "mail.exportattachment" or "mail_export_attachment" =>
                    ExportAttachment(command.CommandId, command.Arguments.DeserializeRequired<AttachmentExportArguments>()),
                "draft.create-reply" or "draft.create" or "mail_create_reply_draft" =>
                    CreateReplyDraft(command.CommandId, command.Arguments.DeserializeRequired<CreateReplyDraftArguments>()),
                "draft.update" => UpdateDraft(command.Arguments.DeserializeRequired<UpdateDraftArguments>()),
                "draft.send" => SendDraft(command.CommandId, command.Arguments.DeserializeRequired<SendDraftArguments>()),
                "reconcile" or "draft.reconcile" => Reconcile(command.CommandId, command.Arguments.DeserializeRequired<ReconcileArguments>()),
                _ => throw new ConnectorCommandException("unsupported_command", $"Unsupported connector command '{command.Type}'.")
            };
            return CommandExecutionResult.Success(result);
        }
        catch (ConnectorCommandException exception)
        {
            return CommandExecutionResult.Failure(exception.Code, exception.Message, exception.Retryable);
        }
        catch (COMException exception)
        {
            _logger.Error($"Outlook COM command {command.CommandId} failed.", exception);
            return CommandExecutionResult.Failure("outlook_com_error", exception.Message, retryable: true);
        }
        catch (Exception exception)
        {
            _logger.Error($"Connector command {command.CommandId} failed.", exception);
            return CommandExecutionResult.Failure("connector_error", exception.Message);
        }
    }

    private object Search(MailSearchArguments arguments)
    {
        var requestedLimit = Math.Clamp(arguments.Limit ?? 25, 1, _configuration.MaxSearchResults);
        var snapshots = new List<MailSnapshot>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var scanned = 0;

        var folders = string.IsNullOrWhiteSpace(arguments.Folder)
            ? _configuration.Folders
            : _configuration.Folders.Where(folder =>
                    string.Equals(folder.Path, arguments.Folder, StringComparison.OrdinalIgnoreCase) &&
                    (string.IsNullOrWhiteSpace(arguments.StoreName) ||
                     string.Equals(folder.StoreName, arguments.StoreName, StringComparison.OrdinalIgnoreCase)))
                .ToList();
        if (folders.Count == 0)
        {
            throw new ConnectorCommandException("folder_not_allowed", "mail.search is limited to configured Outlook folders.");
        }

        foreach (var folderConfiguration in folders)
        {
            object? folder = null;
            object? items = null;
            try
            {
                folder = OutlookFolderResolver.Resolve(_session, folderConfiguration.Path, folderConfiguration.StoreName);
                dynamic outlookFolder = folder;
                items = outlookFolder.Items;
                dynamic outlookItems = items;
                outlookItems.Sort("[ReceivedTime]", true);
                var count = (int)outlookItems.Count;
                for (var index = 1; index <= count && scanned < _configuration.SearchScanLimit; index++)
                {
                    object? item = null;
                    object? mail = null;
                    try
                    {
                        scanned++;
                        item = outlookItems[index];
                        mail = AsMailItem(item);
                        if (mail is null)
                        {
                            continue;
                        }

                        dynamic outlookMail = mail;
                        if (arguments.UnreadOnly == true && !(bool)outlookMail.UnRead)
                        {
                            continue;
                        }

                        var receivedAt = OutlookDates.FromOutlook((DateTime)outlookMail.ReceivedTime);
                        if (arguments.ReceivedAfter is not null && receivedAt < arguments.ReceivedAfter.Value)
                        {
                            break;
                        }

                        if (!MatchesQuery(mail, arguments.Query))
                        {
                            continue;
                        }

                        var snapshot = OutlookDataMapper.Map(
                            mail,
                            arguments.IncludeBody == true,
                            arguments.IncludeBody == true && arguments.IncludeHtml == true);
                        var identity = snapshot.InternetMessageId ?? $"{snapshot.Locator.StoreId}:{snapshot.Locator.EntryId}";
                        if (seen.Add(identity))
                        {
                            snapshots.Add(snapshot);
                        }

                        if (snapshots.Count >= requestedLimit)
                        {
                            return new { mails = snapshots, scanned, truncated = true };
                        }
                    }
                    finally
                    {
                        ComInterop.Release(mail);
                        if (item is not null && !ReferenceEquals(item, mail))
                        {
                            ComInterop.Release(item);
                        }
                    }
                }
            }
            finally
            {
                ComInterop.Release(items);
                ComInterop.Release(folder);
            }
        }

        return new { mails = snapshots, scanned, truncated = scanned >= _configuration.SearchScanLimit };
    }

    private object Get(MailGetArguments arguments)
    {
        object? mail = null;
        try
        {
            mail = GetMail(arguments.ResolveLocator());
            return OutlookDataMapper.Map(mail, arguments.IncludeBody ?? true, arguments.IncludeHtml == true);
        }
        finally
        {
            ComInterop.Release(mail);
        }
    }

    private object ListAttachments(MailGetArguments arguments)
    {
        object? mail = null;
        object? attachments = null;
        try
        {
            mail = GetMail(arguments.ResolveLocator());
            dynamic outlookMail = mail;
            attachments = outlookMail.Attachments;
            return new
            {
                locator = arguments.ResolveLocator(),
                attachments = OutlookDataMapper.MapAttachments(attachments)
            };
        }
        finally
        {
            ComInterop.Release(attachments);
            ComInterop.Release(mail);
        }
    }

    private object ExportAttachment(string commandId, AttachmentExportArguments arguments)
    {
        object? mail = null;
        object? attachments = null;
        object? attachment = null;
        try
        {
            mail = GetMail(arguments.ResolveLocator());
            dynamic outlookMail = mail;
            attachments = outlookMail.Attachments;
            dynamic outlookAttachments = attachments;
            var index = arguments.Index ?? FindAttachmentIndex(attachments, arguments.Name);
            if (index < 1 || index > (int)outlookAttachments.Count)
            {
                throw new ConnectorCommandException("attachment_not_found", $"Attachment index {index} was not found.");
            }

            attachment = outlookAttachments[index];
            dynamic outlookAttachment = attachment;
            var name = PathSafety.SafeFileName((string)outlookAttachment.FileName, $"attachment-{index}");
            var extension = Path.GetExtension(name).ToLowerInvariant();
            if (_configuration.BlockedAttachmentExtensions.Contains(extension, StringComparer.OrdinalIgnoreCase))
            {
                throw new ConnectorCommandException("attachment_type_blocked", $"Attachment type '{extension}' is blocked by connector policy.");
            }

            if ((long)outlookAttachment.Size > _configuration.MaxAttachmentBytes)
            {
                throw new ConnectorCommandException(
                    "attachment_too_large",
                    $"Attachment is {outlookAttachment.Size} bytes; maximum is {_configuration.MaxAttachmentBytes} bytes.");
            }

            var commandDirectory = PathSafety.CreateCommandDirectory(_configuration.ExportDirectory, commandId);
            var outputPath = Path.Combine(commandDirectory, name);
            if (File.Exists(outputPath))
            {
                var existing = new FileInfo(outputPath);
                if (existing.Length == (long)outlookAttachment.Size)
                {
                    using var existingStream = File.OpenRead(outputPath);
                    var existingHash = Convert.ToHexString(SHA256.HashData(existingStream)).ToLowerInvariant();
                    return new
                    {
                        path = outputPath,
                        name,
                        size = existing.Length,
                        sha256 = existingHash,
                        expiresAt = DateTimeOffset.UtcNow.AddHours(_configuration.ExportRetentionHours),
                        idempotentReplay = true
                    };
                }

                File.Delete(outputPath);
            }

            outlookAttachment.SaveAsFile(outputPath);
            var fileInfo = new FileInfo(outputPath);
            if (fileInfo.Length > _configuration.MaxAttachmentBytes)
            {
                File.Delete(outputPath);
                throw new ConnectorCommandException("attachment_too_large", "Saved attachment exceeded the configured size limit.");
            }

            using var stream = File.OpenRead(outputPath);
            var hash = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
            return new
            {
                path = outputPath,
                name,
                size = fileInfo.Length,
                sha256 = hash,
                expiresAt = DateTimeOffset.UtcNow.AddHours(_configuration.ExportRetentionHours)
            };
        }
        finally
        {
            ComInterop.Release(attachment);
            ComInterop.Release(attachments);
            ComInterop.Release(mail);
        }
    }

    private object CreateReplyDraft(string commandId, CreateReplyDraftArguments arguments)
    {
        var draftId = string.IsNullOrWhiteSpace(arguments.DraftId) ? StableDraftId(commandId) : arguments.DraftId;
        var createRequestHash = DraftCreateRequestFingerprint.Compute(draftId, arguments);
        var existing = FindByDraftId(OutlookDefaultFolder.Drafts, draftId);
        if (existing is not null)
        {
            object? existingDraft = null;
            try
            {
                existingDraft = GetMail(existing);
                var storedContentHash = GetUserProperty(existingDraft, ContentHashProperty);
                var currentContentHash = ComputeDraftContentHash(existingDraft);
                if (!string.Equals(storedContentHash, currentContentHash, StringComparison.OrdinalIgnoreCase))
                {
                    throw new ConnectorCommandException(
                        "draft_changed",
                        "The existing Outlook draft changed after the original create command.");
                }

                var storedCreateRequestHash = GetUserProperty(existingDraft, DraftCreateRequestHashProperty);
                if (!string.Equals(storedCreateRequestHash, createRequestHash, StringComparison.OrdinalIgnoreCase))
                {
                    throw new ConnectorCommandException(
                        "draft_create_conflict",
                        "This MailflowDraftId already belongs to a different draft creation payload.");
                }

                return DescribeDraft(
                    existingDraft,
                    draftId,
                    arguments.RunId,
                    ReadDraftVersion(existingDraft, arguments.Version ?? 1),
                    "existing_draft",
                    idempotentReplay: true);
            }
            finally
            {
                ComInterop.Release(existingDraft);
            }
        }

        object? source = null;
        object? draft = null;
        try
        {
            source = GetMail(arguments.ResolveLocator());
            dynamic outlookSource = source;
            draft = arguments.ReplyAll ? outlookSource.ReplyAll() : outlookSource.Reply();
            dynamic outlookDraft = draft;
            if (!string.IsNullOrWhiteSpace(arguments.Subject))
            {
                outlookDraft.Subject = arguments.Subject;
            }

            if (!string.IsNullOrWhiteSpace(arguments.HtmlBody))
            {
                outlookDraft.HTMLBody = arguments.HtmlBody + "<br><br>" + outlookDraft.HTMLBody;
            }
            else if (!string.IsNullOrWhiteSpace(arguments.Body))
            {
                outlookDraft.Body = arguments.Body + Environment.NewLine + Environment.NewLine + outlookDraft.Body;
            }
            else
            {
                throw new ConnectorCommandException("invalid_arguments", "A reply body or htmlBody is required.");
            }

            SetUserProperty(draft, DraftIdProperty, draftId);
            SetUserProperty(draft, RunIdProperty, arguments.RunId ?? "");
            SetUserProperty(draft, DraftVersionProperty, Math.Max(1, arguments.Version ?? 1).ToString());
            SetUserProperty(draft, DraftCreateRequestHashProperty, createRequestHash);
            outlookDraft.Save();
            var contentHash = ComputeDraftContentHash(draft);
            SetUserProperty(draft, ContentHashProperty, contentHash);
            outlookDraft.Save();
            return DescribeDraft(
                draft,
                draftId,
                arguments.RunId,
                Math.Max(1, arguments.Version ?? 1),
                "draft");
        }
        finally
        {
            ComInterop.Release(draft);
            ComInterop.Release(source);
        }
    }

    private object UpdateDraft(UpdateDraftArguments arguments)
    {
        if (string.IsNullOrWhiteSpace(arguments.DraftId) || arguments.Version < 1)
        {
            throw new ConnectorCommandException("invalid_arguments", "draft.update requires draftId and a positive version.");
        }

        if (arguments.Body is not null && arguments.HtmlBody is not null)
        {
            throw new ConnectorCommandException("invalid_arguments", "draft.update accepts body or htmlBody, not both.");
        }

        if (arguments.Subject is null && arguments.Body is null && arguments.HtmlBody is null &&
            arguments.To is null && arguments.Cc is null && arguments.Bcc is null)
        {
            throw new ConnectorCommandException("invalid_arguments", "draft.update requires at least one field to update.");
        }

        object? draft = null;
        try
        {
            var locator = arguments.Locator ?? FindByDraftId(OutlookDefaultFolder.Drafts, arguments.DraftId)
                ?? throw new ConnectorCommandException("draft_not_found", "No Outlook draft carries the requested MailflowDraftId.");
            draft = GetMail(locator);
            dynamic outlookDraft = draft;
            var storedDraftId = GetUserProperty(draft, DraftIdProperty);
            if (!string.Equals(storedDraftId, arguments.DraftId, StringComparison.Ordinal))
            {
                throw new ConnectorCommandException("draft_identity_mismatch", "Outlook draft does not carry the requested MailflowDraftId.");
            }

            var currentVersion = ReadDraftVersion(draft, 1);
            var storedHash = GetUserProperty(draft, ContentHashProperty);
            var currentHash = ComputeDraftContentHash(draft);
            var updateRequestHash = DraftUpdateRequestFingerprint.Compute(arguments);
            if (arguments.Version == currentVersion)
            {
                if (!string.Equals(storedHash, currentHash, StringComparison.OrdinalIgnoreCase))
                {
                    throw new ConnectorCommandException("draft_changed", "The version marker matches, but Outlook draft content changed outside Mailflow.");
                }

                var storedUpdateRequestHash = GetUserProperty(draft, DraftUpdateRequestHashProperty);
                if (!string.Equals(storedUpdateRequestHash, updateRequestHash, StringComparison.OrdinalIgnoreCase))
                {
                    throw new ConnectorCommandException(
                        "draft_version_conflict",
                        "This Outlook draft version was produced by a different update payload.");
                }

                return DescribeDraft(
                    draft,
                    arguments.DraftId,
                    arguments.RunId ?? GetUserProperty(draft, RunIdProperty),
                    currentVersion,
                    "updated",
                    idempotentReplay: true);
            }

            if (arguments.Version < currentVersion)
            {
                throw new ConnectorCommandException(
                    "draft_version_conflict",
                    $"Requested draft version {arguments.Version} is older than Outlook version {currentVersion}.");
            }

            if (arguments.Version != currentVersion + 1)
            {
                throw new ConnectorCommandException(
                    "draft_version_gap",
                    $"Requested draft version {arguments.Version} must follow Outlook version {currentVersion}.");
            }

            if (string.IsNullOrWhiteSpace(arguments.ExpectedContentHash) ||
                !string.Equals(arguments.ExpectedContentHash, currentHash, StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(storedHash, currentHash, StringComparison.OrdinalIgnoreCase))
            {
                throw new ConnectorCommandException(
                    "draft_changed",
                    "Outlook draft content does not match the version that Core requested to update.");
            }

            if (arguments.Subject is not null)
            {
                outlookDraft.Subject = arguments.Subject;
            }

            if (arguments.HtmlBody is not null)
            {
                outlookDraft.HTMLBody = arguments.HtmlBody;
            }
            else if (arguments.Body is not null)
            {
                outlookDraft.Body = arguments.Body;
            }

            if (arguments.To is not null || arguments.Cc is not null || arguments.Bcc is not null)
            {
                ReplaceRecipients(draft, OutlookRecipientType.To, arguments.To);
                ReplaceRecipients(draft, OutlookRecipientType.Cc, arguments.Cc);
                ReplaceRecipients(draft, OutlookRecipientType.Bcc, arguments.Bcc);
                object? recipients = null;
                try
                {
                    recipients = outlookDraft.Recipients;
                    dynamic outlookRecipients = recipients;
                    if ((int)outlookRecipients.Count == 0)
                    {
                        throw new ConnectorCommandException("invalid_recipients", "An Outlook draft must have at least one recipient.");
                    }

                    if (!(bool)outlookRecipients.ResolveAll())
                    {
                        throw new ConnectorCommandException("unresolved_recipients", "One or more Outlook recipients could not be resolved.");
                    }
                }
                finally
                {
                    ComInterop.Release(recipients);
                }
            }

            if (arguments.RunId is not null)
            {
                SetUserProperty(draft, RunIdProperty, arguments.RunId);
            }

            outlookDraft.Save();
            var updatedHash = ComputeDraftContentHash(draft);
            SetUserProperty(draft, DraftVersionProperty, arguments.Version.ToString());
            SetUserProperty(draft, ContentHashProperty, updatedHash);
            SetUserProperty(draft, DraftUpdateRequestHashProperty, updateRequestHash);
            outlookDraft.Save();
            return DescribeDraft(
                draft,
                arguments.DraftId,
                arguments.RunId ?? GetUserProperty(draft, RunIdProperty),
                arguments.Version,
                "updated");
        }
        finally
        {
            ComInterop.Release(draft);
        }
    }

    private object SendDraft(string commandId, SendDraftArguments arguments)
    {
        if (string.IsNullOrWhiteSpace(arguments.DraftId))
        {
            throw new ConnectorCommandException("invalid_arguments", "draft.send requires draftId.");
        }

        if (_configuration.RequireApprovalTokenForSend && string.IsNullOrWhiteSpace(arguments.ApprovalToken))
        {
            throw new ConnectorCommandException("approval_required", "draft.send requires a one-time approvalToken.");
        }

        if (string.IsNullOrWhiteSpace(arguments.ExpectedContentHash))
        {
            throw new ConnectorCommandException(
                "content_hash_required",
                "draft.send requires the approval-bound expectedContentHash returned by Outlook.");
        }

        var existingJournal = _sendJournal.Get(arguments.DraftId);
        if (existingJournal?.State == "submitted")
        {
            return new { draftId = arguments.DraftId, state = "already_submitted", existingJournal.RecordedAt };
        }

        if (existingJournal?.State == "prepared")
        {
            throw new ConnectorCommandException(
                "send_unknown",
                "A previous send crossed the Outlook COM boundary without a durable result. Run reconcile; the connector will not resend blindly.");
        }

        object? draft = null;
        try
        {
            var locator = arguments.ResolveLocator();
            draft = GetMail(locator);
            dynamic outlookDraft = draft;
            var storedDraftId = GetUserProperty(draft, DraftIdProperty);
            if (!string.Equals(storedDraftId, arguments.DraftId, StringComparison.Ordinal))
            {
                throw new ConnectorCommandException("draft_identity_mismatch", "Outlook draft does not carry the requested MailflowDraftId.");
            }

            var storedHash = GetUserProperty(draft, ContentHashProperty);
            var currentHash = ComputeDraftContentHash(draft);
            if (!string.Equals(storedHash, currentHash, StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(currentHash, arguments.ExpectedContentHash, StringComparison.OrdinalIgnoreCase))
            {
                throw new ConnectorCommandException("draft_changed", "Draft content version does not match the approved content hash.");
            }

            _sendJournal.Record(arguments.DraftId, commandId, "prepared", locator.EntryId, locator.StoreId);
            outlookDraft.Send();
            _sendJournal.Record(arguments.DraftId, commandId, "submitted", locator.EntryId, locator.StoreId);
            return new
            {
                draftId = arguments.DraftId,
                state = "submitted",
                submittedAt = DateTimeOffset.UtcNow,
                note = "Outlook accepted Send(); use reconcile for provider-side confirmation."
            };
        }
        finally
        {
            ComInterop.Release(draft);
        }
    }

    private object Reconcile(string commandId, ReconcileArguments arguments)
    {
        if (string.IsNullOrWhiteSpace(arguments.DraftId))
        {
            throw new ConnectorCommandException("invalid_arguments", "reconcile requires draftId.");
        }

        var draftMatch = FindByDraftId(OutlookDefaultFolder.Drafts, arguments.DraftId);
        if (draftMatch is not null)
        {
            var resolved = string.Equals(arguments.Resolution, "not-sent", StringComparison.OrdinalIgnoreCase);
            if (resolved)
            {
                _sendJournal.Record(arguments.DraftId, commandId, "reconciled_not_sent", draftMatch.EntryId, draftMatch.StoreId);
            }

            return new { draftId = arguments.DraftId, state = "draft", locator = draftMatch, resolved };
        }

        var sentMatch = FindByDraftId(OutlookDefaultFolder.SentMail, arguments.DraftId);
        if (sentMatch is not null)
        {
            _sendJournal.Record(arguments.DraftId, commandId, "submitted", sentMatch.EntryId, sentMatch.StoreId);
            return new { draftId = arguments.DraftId, state = "sent", locator = sentMatch };
        }

        if (string.Equals(arguments.Resolution, "sent", StringComparison.OrdinalIgnoreCase))
        {
            _sendJournal.Record(arguments.DraftId, commandId, "submitted", null, null);
            return new { draftId = arguments.DraftId, state = "sent", locator = (OutlookLocator?)null, resolved = true };
        }

        var journal = _sendJournal.Get(arguments.DraftId);
        return new
        {
            draftId = arguments.DraftId,
            state = journal?.State == "prepared" ? "send_unknown" : "not_found",
            journal
        };
    }

    private OutlookLocator? FindByDraftId(OutlookDefaultFolder defaultFolder, string draftId)
    {
        object? folder = null;
        object? items = null;
        try
        {
            dynamic session = _session;
            folder = session.GetDefaultFolder((int)defaultFolder);
            dynamic outlookFolder = folder;
            items = outlookFolder.Items;
            dynamic outlookItems = items;
            outlookItems.Sort("[LastModificationTime]", true);
            var count = Math.Min((int)outlookItems.Count, _configuration.SearchScanLimit);
            for (var index = 1; index <= count; index++)
            {
                object? item = null;
                object? mail = null;
                try
                {
                    item = outlookItems[index];
                    mail = AsMailItem(item);
                    if (mail is not null && string.Equals(GetUserProperty(mail, DraftIdProperty), draftId, StringComparison.Ordinal))
                    {
                        dynamic outlookMail = mail;
                        return new OutlookLocator(
                            (string)outlookMail.EntryID,
                            (string)outlookFolder.StoreID,
                            (string)outlookFolder.FullFolderPath);
                    }
                }
                finally
                {
                    ComInterop.Release(mail);
                    if (item is not null && !ReferenceEquals(item, mail))
                    {
                        ComInterop.Release(item);
                    }
                }
            }

            return null;
        }
        finally
        {
            ComInterop.Release(items);
            ComInterop.Release(folder);
        }
    }

    private static object? AsMailItem(object? item)
    {
        if (item is null) return null;
        try
        {
            dynamic outlookItem = item;
            return (int)outlookItem.Class == OutlookCom.MailItemClass ? item : null;
        }
        catch (Exception exception) when (exception is COMException or Microsoft.CSharp.RuntimeBinder.RuntimeBinderException)
        {
            return null;
        }
    }

    private object GetMail(OutlookLocator locator)
    {
        dynamic session = _session;
        object item;
        try
        {
            item = string.IsNullOrWhiteSpace(locator.StoreId)
                ? session.GetItemFromID(locator.EntryId)
                : session.GetItemFromID(locator.EntryId, locator.StoreId);
        }
        catch (COMException exception)
        {
            throw new ConnectorCommandException("mail_not_found", "Outlook could not resolve the supplied mail locator.", false, exception);
        }

        var mail = AsMailItem(item);
        if (mail is not null)
        {
            return mail;
        }

        ComInterop.Release(item);
        throw new ConnectorCommandException("not_a_mail", "The Outlook locator does not reference a MailItem.");
    }

    private static bool MatchesQuery(object mailObject, string? query)
    {
        if (string.IsNullOrWhiteSpace(query))
        {
            return true;
        }

        dynamic mail = mailObject;
        return Contains((string?)mail.Subject, query) || Contains((string?)mail.SenderName, query) ||
               Contains(OutlookDataMapper.ResolveSenderSmtp(mailObject), query) || Contains((string?)mail.Body, query);
    }

    private static bool Contains(string? value, string query) =>
        value?.Contains(query, StringComparison.OrdinalIgnoreCase) == true;

    private static int FindAttachmentIndex(object attachmentsObject, string? requestedName)
    {
        if (string.IsNullOrWhiteSpace(requestedName))
        {
            throw new ConnectorCommandException("invalid_arguments", "attachment.export requires index or name.");
        }

        dynamic attachments = attachmentsObject;
        for (var index = 1; index <= (int)attachments.Count; index++)
        {
            object? attachment = null;
            try
            {
                attachment = attachments[index];
                dynamic outlookAttachment = attachment;
                if (string.Equals((string)outlookAttachment.FileName, requestedName, StringComparison.OrdinalIgnoreCase))
                {
                    return index;
                }
            }
            finally
            {
                ComInterop.Release(attachment);
            }
        }

        throw new ConnectorCommandException("attachment_not_found", $"Attachment '{requestedName}' was not found.");
    }

    private static void SetUserProperty(object mailObject, string name, string value)
    {
        dynamic mail = mailObject;
        object? properties = null;
        object? property = null;
        try
        {
            properties = mail.UserProperties;
            dynamic outlookProperties = properties;
            property = outlookProperties.Find(name, true);
            property ??= outlookProperties.Add(name, 1, true, Type.Missing);
            dynamic outlookProperty = property;
            outlookProperty.Value = value;
        }
        finally
        {
            ComInterop.Release(property);
            ComInterop.Release(properties);
        }
    }

    private static string? GetUserProperty(object mailObject, string name)
    {
        dynamic mail = mailObject;
        object? properties = null;
        object? property = null;
        try
        {
            properties = mail.UserProperties;
            dynamic outlookProperties = properties;
            property = outlookProperties.Find(name, true);
            if (property is null) return null;
            dynamic outlookProperty = property;
            return outlookProperty.Value?.ToString();
        }
        finally
        {
            ComInterop.Release(property);
            ComInterop.Release(properties);
        }
    }

    private static string ComputeDraftContentHash(object draftObject)
    {
        dynamic draft = draftObject;
        object? attachments = null;
        try
        {
            var format = (int)draft.BodyFormat;
            var content = format == (int)OutlookBodyFormat.Html ? (string?)draft.HTMLBody : (string?)draft.Body;
            attachments = draft.Attachments;
            var attachmentMetadata = OutlookDataMapper.MapAttachments(attachments)
                .Select(item => new DraftAttachmentFingerprint(
                    item.Index,
                    item.Name,
                    item.Size,
                    item.ContentId,
                    item.MimeType))
                .ToArray();
            return DraftContentFingerprint.Compute(new DraftFingerprintInput(
                draft.Subject ?? "",
                ResolveRecipientDisplay(draftObject, OutlookRecipientType.To),
                ResolveRecipientDisplay(draftObject, OutlookRecipientType.Cc),
                ResolveRecipientDisplay(draftObject, OutlookRecipientType.Bcc),
                ((OutlookBodyFormat)format).ToString(),
                content ?? "",
                attachmentMetadata));
        }
        finally
        {
            ComInterop.Release(attachments);
        }
    }

    private static object DescribeDraft(
        object draftObject,
        string draftId,
        string? runId,
        int version,
        string state,
        bool idempotentReplay = false)
    {
        dynamic draft = draftObject;
        object? folder = null;
        try
        {
            folder = draft.Parent;
            dynamic? outlookFolder = folder;
            var contentHash = ComputeDraftContentHash(draftObject);
            return new
            {
                draftId,
                runId,
                version,
                fingerprintSchema = DraftContentFingerprint.Schema,
                contentHash,
                locator = new OutlookLocator(
                    (string)draft.EntryID,
                    folder is null ? null : (string?)outlookFolder.StoreID,
                    folder is null ? null : (string?)outlookFolder.FullFolderPath),
                subject = (string?)draft.Subject,
                to = ResolveRecipientDisplay(draftObject, OutlookRecipientType.To),
                cc = ResolveRecipientDisplay(draftObject, OutlookRecipientType.Cc),
                bcc = ResolveRecipientDisplay(draftObject, OutlookRecipientType.Bcc),
                state,
                idempotentReplay
            };
        }
        finally
        {
            ComInterop.Release(folder);
        }
    }

    private static int ReadDraftVersion(object draft, int fallback)
    {
        var value = GetUserProperty(draft, DraftVersionProperty);
        return int.TryParse(value, out var parsed) && parsed > 0 ? parsed : Math.Max(1, fallback);
    }

    private static void ReplaceRecipients(
        object draftObject,
        OutlookRecipientType type,
        IReadOnlyList<string>? replacement)
    {
        if (replacement is null)
        {
            return;
        }

        dynamic draft = draftObject;
        object? recipients = null;
        try
        {
            recipients = draft.Recipients;
            dynamic outlookRecipients = recipients;
            for (var index = (int)outlookRecipients.Count; index >= 1; index--)
            {
                object? recipient = null;
                try
                {
                    recipient = outlookRecipients[index];
                    dynamic outlookRecipient = recipient;
                    if ((OutlookRecipientType)(int)outlookRecipient.Type == type)
                    {
                        outlookRecipients.Remove(index);
                    }
                }
                finally
                {
                    ComInterop.Release(recipient);
                }
            }

            foreach (var value in replacement)
            {
                var address = value?.Trim();
                if (string.IsNullOrWhiteSpace(address))
                {
                    throw new ConnectorCommandException("invalid_recipients", "Recipient values cannot be empty.");
                }

                object? recipient = null;
                try
                {
                    recipient = outlookRecipients.Add(address);
                    dynamic outlookRecipient = recipient;
                    outlookRecipient.Type = (int)type;
                }
                finally
                {
                    ComInterop.Release(recipient);
                }
            }
        }
        finally
        {
            ComInterop.Release(recipients);
        }
    }

    private static string StableDraftId(string commandId)
    {
        var digest = SHA256.HashData(Encoding.UTF8.GetBytes(commandId));
        return $"draft_{Convert.ToHexString(digest.AsSpan(0, 16)).ToLowerInvariant()}";
    }

    private static IReadOnlyList<string> ResolveRecipientDisplay(object mailObject, OutlookRecipientType type)
    {
        dynamic mail = mailObject;
        object? recipients = null;
        var values = new List<string>();
        try
        {
            recipients = mail.Recipients;
            dynamic outlookRecipients = recipients;
            for (var index = 1; index <= (int)outlookRecipients.Count; index++)
            {
                object? recipient = null;
                object? address = null;
                try
                {
                    recipient = outlookRecipients[index];
                    dynamic outlookRecipient = recipient;
                    if ((OutlookRecipientType)(int)outlookRecipient.Type != type)
                    {
                        continue;
                    }

                    address = outlookRecipient.AddressEntry;
                    values.Add(address is null ? (string)outlookRecipient.Name : OutlookDataMapper.ResolveAddressEntry(address));
                }
                finally
                {
                    ComInterop.Release(address);
                    ComInterop.Release(recipient);
                }
            }

            return values;
        }
        finally
        {
            ComInterop.Release(recipients);
        }
    }
}

public sealed class MailSearchArguments
{
    public string? Query { get; init; }
    public string? Folder { get; init; }
    public string? StoreName { get; init; }
    public int? Limit { get; init; }
    public DateTimeOffset? ReceivedAfter { get; init; }
    public bool? UnreadOnly { get; init; }
    public bool? IncludeBody { get; init; }
    public bool? IncludeHtml { get; init; }
}

public class MailGetArguments
{
    public OutlookLocator? Locator { get; init; }
    public string? EntryId { get; init; }
    public string? StoreId { get; init; }
    public bool? IncludeBody { get; init; }
    public bool? IncludeHtml { get; init; }

    public OutlookLocator ResolveLocator() => Locator ??
        (!string.IsNullOrWhiteSpace(EntryId)
            ? new OutlookLocator(EntryId, StoreId)
            : throw new ConnectorCommandException("invalid_arguments", "A locator or entryId is required."));
}

public sealed class AttachmentExportArguments : MailGetArguments
{
    public int? Index { get; init; }
    public string? Name { get; init; }
}

public sealed class CreateReplyDraftArguments : MailGetArguments
{
    public string? DraftId { get; init; }
    public string? RunId { get; init; }
    public string? Body { get; init; }
    public string? HtmlBody { get; init; }
    public string? Subject { get; init; }
    public string? ContentHash { get; init; }
    public bool ReplyAll { get; init; }
    public int? Version { get; init; }
}

public sealed class UpdateDraftArguments : MailGetArguments
{
    public required string DraftId { get; init; }
    public required int Version { get; init; }
    public string? RunId { get; init; }
    public string? ExpectedContentHash { get; init; }
    public string? Subject { get; init; }
    public string? Body { get; init; }
    public string? HtmlBody { get; init; }
    public IReadOnlyList<string>? To { get; init; }
    public IReadOnlyList<string>? Cc { get; init; }
    public IReadOnlyList<string>? Bcc { get; init; }
}

public sealed class SendDraftArguments : MailGetArguments
{
    public required string DraftId { get; init; }
    public string? ExpectedContentHash { get; init; }
    public string? ApprovalToken { get; init; }
}

public sealed class ReconcileArguments
{
    public required string DraftId { get; init; }
    public string? Resolution { get; init; }
}

public static class PathSafety
{
    public static string SafeFileName(string? value, string fallback)
    {
        var name = Path.GetFileName(string.IsNullOrWhiteSpace(value) ? fallback : value);
        foreach (var character in Path.GetInvalidFileNameChars())
        {
            name = name.Replace(character, '_');
        }

        name = name.Trim().TrimEnd('.');
        return string.IsNullOrWhiteSpace(name) ? fallback : name[..Math.Min(name.Length, 180)];
    }

    public static string CreateCommandDirectory(string exportRoot, string commandId)
    {
        var root = Path.GetFullPath(exportRoot).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var safeCommandId = SafeFileName(commandId, Guid.NewGuid().ToString("N"));
        var target = Path.GetFullPath(Path.Combine(root, safeCommandId));
        if (!target.StartsWith(root, StringComparison.OrdinalIgnoreCase))
        {
            throw new ConnectorCommandException("unsafe_export_path", "Attachment export path escaped the configured root.");
        }

        Directory.CreateDirectory(target);
        return target;
    }

    public static string UniqueFilePath(string directory, string fileName)
    {
        var candidate = Path.Combine(directory, fileName);
        if (!File.Exists(candidate))
        {
            return candidate;
        }

        var stem = Path.GetFileNameWithoutExtension(fileName);
        var extension = Path.GetExtension(fileName);
        for (var suffix = 2; suffix < 10_000; suffix++)
        {
            candidate = Path.Combine(directory, $"{stem}-{suffix}{extension}");
            if (!File.Exists(candidate))
            {
                return candidate;
            }
        }

        throw new IOException("Could not allocate a unique attachment export file name.");
    }
}
