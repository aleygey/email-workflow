using System.Net;
using System.Runtime.InteropServices;

namespace Mailflow.OutlookConnector;

internal static class OutlookDataMapper
{
    private const string InternetMessageIdSchema = "http://schemas.microsoft.com/mapi/proptag/0x1035001E";
    private const string SmtpAddressSchema = "http://schemas.microsoft.com/mapi/proptag/0x39FE001E";
    private const string AttachmentMimeSchema = "http://schemas.microsoft.com/mapi/proptag/0x370E001E";
    private const string AttachmentContentIdSchema = "http://schemas.microsoft.com/mapi/proptag/0x3712001E";

    public static MailSnapshot Map(object mailObject, bool includeBody, bool includeHtml = false)
    {
        dynamic mail = mailObject;
        object? folder = null;
        object? attachments = null;
        try
        {
            folder = mail.Parent;
            dynamic? outlookFolder = folder;
            var locator = new OutlookLocator(
                Safe(() => mail.EntryID) ?? throw new ConnectorCommandException("mail_not_saved", "Mail has no EntryID."),
                folder is null ? null : Safe(() => (string)outlookFolder.StoreID),
                folder is null ? null : Safe(() => (string)outlookFolder.FullFolderPath));

            attachments = mail.Attachments;
            var attachmentSummaries = MapAttachments(attachments);
            var receivedAt = OutlookDates.FromOutlook(Safe(() => mail.ReceivedTime, DateTime.Now));
            var sentTime = Safe(() => mail.SentOn, DateTime.MinValue);
            return new MailSnapshot(
                locator,
                ComInterop.GetStringProperty(mail, InternetMessageIdSchema),
                Safe(() => mail.ConversationID),
                Safe(() => mail.Subject) ?? "",
                Safe(() => mail.SenderName) ?? "",
                ResolveSenderSmtp(mail),
                ResolveRecipients(mailObject, OutlookRecipientType.To),
                ResolveRecipients(mailObject, OutlookRecipientType.Cc),
                receivedAt,
                sentTime == DateTime.MinValue ? null : OutlookDates.FromOutlook(sentTime),
                Safe(() => mail.UnRead, false),
                locator.FolderPath ?? "",
                includeBody ? Truncate(Safe(() => mail.Body), 200_000) : null,
                includeBody && includeHtml ? Truncate(Safe(() => mail.HTMLBody), 400_000) : null,
                attachmentSummaries);
        }
        finally
        {
            ComInterop.Release(attachments);
            ComInterop.Release(folder);
        }
    }

    public static IReadOnlyList<AttachmentSummary> MapAttachments(object attachmentsObject)
    {
        dynamic attachments = attachmentsObject;
        var result = new List<AttachmentSummary>();
        var count = Safe(() => attachments.Count, 0);
        for (var index = 1; index <= count; index++)
        {
            object? attachment = null;
            try
            {
                attachment = attachments[index];
                dynamic outlookAttachment = attachment;
                result.Add(new AttachmentSummary(
                    index,
                    Safe(() => (string)outlookAttachment.FileName) ?? $"attachment-{index}",
                    Safe(() => (int)outlookAttachment.Size, 0),
                    ComInterop.GetStringProperty(attachment, AttachmentContentIdSchema),
                    ComInterop.GetStringProperty(attachment, AttachmentMimeSchema)));
            }
            finally
            {
                ComInterop.Release(attachment);
            }
        }

        return result;
    }

    public static string ResolveSenderSmtp(object mailObject)
    {
        dynamic mail = mailObject;
        var emailType = Safe(() => mail.SenderEmailType) ?? "";
        if (!string.Equals(emailType, "EX", StringComparison.OrdinalIgnoreCase))
        {
            return Safe(() => mail.SenderEmailAddress) ?? "";
        }

        object? sender = null;
        object? exchangeUser = null;
        object? distributionList = null;
        try
        {
            sender = mail.Sender;
            dynamic outlookSender = sender!;
            exchangeUser = sender is null ? null : ComInterop.Try(() => (object?)outlookSender.GetExchangeUser());
            string? smtp = null;
            if (exchangeUser is not null)
            {
                dynamic outlookExchangeUser = exchangeUser;
                smtp = Safe(() => (string)outlookExchangeUser.PrimarySmtpAddress);
            }

            if (!string.IsNullOrWhiteSpace(smtp))
            {
                return smtp;
            }

            distributionList = sender is null ? null : ComInterop.Try(() => (object?)outlookSender.GetExchangeDistributionList());
            if (distributionList is not null)
            {
                dynamic outlookDistributionList = distributionList;
                smtp = Safe(() => (string)outlookDistributionList.PrimarySmtpAddress);
            }

            if (!string.IsNullOrWhiteSpace(smtp))
            {
                return smtp;
            }

            return sender is null ? "" : ComInterop.GetStringProperty(sender, SmtpAddressSchema) ?? "";
        }
        catch (COMException)
        {
            return Safe(() => mail.SenderEmailAddress) ?? "";
        }
        finally
        {
            ComInterop.Release(distributionList);
            ComInterop.Release(exchangeUser);
            ComInterop.Release(sender);
        }
    }

    public static string ResolveAddressEntry(object addressObject)
    {
        dynamic address = addressObject;
        var type = Safe(() => address.Type) ?? "";
        if (!string.Equals(type, "EX", StringComparison.OrdinalIgnoreCase))
        {
            return Safe(() => address.Address) ?? "";
        }

        object? exchangeUser = null;
        object? distributionList = null;
        try
        {
            exchangeUser = ComInterop.Try(() => (object?)address.GetExchangeUser());
            string? smtp = null;
            if (exchangeUser is not null)
            {
                dynamic outlookExchangeUser = exchangeUser;
                smtp = Safe(() => (string)outlookExchangeUser.PrimarySmtpAddress);
            }

            if (!string.IsNullOrWhiteSpace(smtp))
            {
                return smtp;
            }

            distributionList = ComInterop.Try(() => (object?)address.GetExchangeDistributionList());
            if (distributionList is not null)
            {
                dynamic outlookDistributionList = distributionList;
                smtp = Safe(() => (string)outlookDistributionList.PrimarySmtpAddress);
            }

            return !string.IsNullOrWhiteSpace(smtp)
                ? smtp
                : ComInterop.GetStringProperty(address, SmtpAddressSchema) ?? Safe(() => address.Address) ?? "";
        }
        finally
        {
            ComInterop.Release(distributionList);
            ComInterop.Release(exchangeUser);
        }
    }

    public static string ToPlainText(string html)
    {
        // Used only as a conservative display/search fallback; the original HTML is never executed.
        var withoutTags = System.Text.RegularExpressions.Regex.Replace(html, "<[^>]+>", " ");
        return WebUtility.HtmlDecode(withoutTags);
    }

    private static IReadOnlyList<string> ResolveRecipients(object mailObject, OutlookRecipientType type)
    {
        dynamic mail = mailObject;
        object? recipients = null;
        var result = new List<string>();
        try
        {
            recipients = mail.Recipients;
            dynamic outlookRecipients = recipients;
            var count = Safe(() => (int)outlookRecipients.Count, 0);
            for (var index = 1; index <= count; index++)
            {
                object? recipient = null;
                object? address = null;
                try
                {
                    recipient = outlookRecipients[index];
                    dynamic outlookRecipient = recipient;
                    if ((OutlookRecipientType)Safe(() => (int)outlookRecipient.Type, 0) != type)
                    {
                        continue;
                    }

                    address = outlookRecipient.AddressEntry;
                    var smtp = address is null ? "" : ResolveAddressEntry(address);
                    if (string.IsNullOrWhiteSpace(smtp))
                    {
                        smtp = Safe(() => (string)outlookRecipient.Address) ?? Safe(() => (string)outlookRecipient.Name) ?? "";
                    }

                    if (!string.IsNullOrWhiteSpace(smtp))
                    {
                        result.Add(smtp);
                    }
                }
                finally
                {
                    ComInterop.Release(address);
                    ComInterop.Release(recipient);
                }
            }

            return result;
        }
        finally
        {
            ComInterop.Release(recipients);
        }
    }

    private static string? Truncate(string? value, int maximumLength) =>
        value is { Length: > 0 } ? value[..Math.Min(value.Length, maximumLength)] : value;

    private static T? Safe<T>(Func<T> operation, T? fallback = default)
    {
        try
        {
            return operation();
        }
        catch (COMException)
        {
            return fallback;
        }
    }
}
