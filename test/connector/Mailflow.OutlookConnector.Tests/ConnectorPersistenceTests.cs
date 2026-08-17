using Mailflow.OutlookConnector;
using System.Text.Json;
using Xunit;

namespace Mailflow.OutlookConnector.Tests;

public sealed class ConnectorPersistenceTests : IDisposable
{
    private readonly string _directory = Path.Combine(Path.GetTempPath(), $"mailflow-connector-tests-{Guid.NewGuid():N}");

    public ConnectorPersistenceTests() => Directory.CreateDirectory(_directory);

    [Fact]
    public void StableEventIdUsesInternetMessageIdAcrossOutlookMoves()
    {
        var first = Snapshot(new OutlookLocator("entry-before", "store", "Inbox"), "<ABC@Example.com>");
        var second = Snapshot(new OutlookLocator("entry-after", "store", "Mailflow"), " <abc@example.com> ");

        Assert.Equal(
            ConnectorEventEnvelope.StableEventId("connector", first),
            ConnectorEventEnvelope.StableEventId("connector", second));
    }

    [Fact]
    public void JsonlOutboxSurvivesRestartAndAcknowledgesSelectedEvents()
    {
        var logPath = Path.Combine(_directory, "connector.log");
        using var logger = new ConnectorLogger(logPath);
        var path = Path.Combine(_directory, "events.jsonl");
        var outbox = new JsonlOutbox(path, logger);
        var first = Envelope("evt_one", DateTimeOffset.Parse("2026-01-01T00:00:00Z"));
        var second = Envelope("evt_two", DateTimeOffset.Parse("2026-01-02T00:00:00Z"));

        Assert.True(outbox.Append(first));
        Assert.True(outbox.Append(second));
        Assert.False(outbox.Append(first));
        Assert.Single(outbox.Acknowledge([first.EventId]));

        var reloaded = new JsonlOutbox(path, logger);
        Assert.Equal(1, reloaded.Count);
        Assert.Equal(second.EventId, Assert.Single(reloaded.Peek(10)).EventId);
    }

    [Fact]
    public void CheckpointNeverMovesBackwards()
    {
        var path = Path.Combine(_directory, "checkpoints.json");
        var store = new CheckpointStore(path);
        var newer = DateTimeOffset.Parse("2026-01-02T00:00:00Z");
        store.Advance("inbox", newer);
        store.Advance("inbox", newer.AddDays(-1));

        Assert.Equal(newer, new CheckpointStore(path).Get("inbox"));
    }

    [Fact]
    public void SendJournalPersistsPreparedBoundaryBeforeComSend()
    {
        var path = Path.Combine(_directory, "send-journal.jsonl");
        var journal = new SendJournal(path);
        journal.Record("draft-1", "command-1", "prepared", "entry", "store");

        var reloaded = new SendJournal(path).Get("draft-1");
        Assert.NotNull(reloaded);
        Assert.Equal("prepared", reloaded.State);
        Assert.Equal("command-1", reloaded.CommandId);
    }

    [Fact]
    public void ExportDirectoryCannotEscapeConfiguredRoot()
    {
        var root = Path.Combine(_directory, "exports");
        var path = PathSafety.CreateCommandDirectory(root, "..\\..\\unsafe");

        Assert.StartsWith(Path.GetFullPath(root), path, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("..", Path.GetRelativePath(root, path));
    }

    [Fact]
    public void DraftFingerprintBindsRecipientsSubjectBodyAndAttachments()
    {
        var baseline = FingerprintInput();
        var hash = DraftContentFingerprint.Compute(baseline);

        Assert.NotEqual(hash, DraftContentFingerprint.Compute(baseline with { Subject = "Changed" }));
        Assert.NotEqual(hash, DraftContentFingerprint.Compute(baseline with { To = ["other@example.com"] }));
        Assert.NotEqual(hash, DraftContentFingerprint.Compute(baseline with { Body = "Changed" }));
        Assert.NotEqual(hash, DraftContentFingerprint.Compute(baseline with
        {
            Attachments = [new DraftAttachmentFingerprint(1, "report.txt", 11, null, "text/plain")]
        }));
    }

    [Fact]
    public void DraftFingerprintNormalizesRecipientOrderCaseAndLineEndings()
    {
        var first = FingerprintInput() with
        {
            To = ["Second@Example.com", "first@example.com"],
            Body = "line one\r\nline two"
        };
        var second = FingerprintInput() with
        {
            To = [" FIRST@example.com ", "second@example.com"],
            Body = "line one\nline two"
        };

        Assert.Equal(DraftContentFingerprint.Compute(first), DraftContentFingerprint.Compute(second));
    }

    [Fact]
    public void CommandArgumentsExposeHtmlAndVersionedDraftUpdateContract()
    {
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var getJson = JsonSerializer.Serialize(new MailGetArguments
        {
            EntryId = "entry",
            IncludeBody = true,
            IncludeHtml = true
        }, options);
        var updateJson = JsonSerializer.Serialize(new UpdateDraftArguments
        {
            DraftId = "draft-1",
            Version = 2,
            ExpectedContentHash = "old-hash",
            Body = "approved body",
            To = ["reviewer@example.com"]
        }, options);

        Assert.Contains("\"includeHtml\":true", getJson);
        Assert.Contains("\"version\":2", updateJson);
        Assert.Contains("\"expectedContentHash\":\"old-hash\"", updateJson);
    }

    [Fact]
    public void DraftUpdateRequestFingerprintMakesSameVersionRetriesPayloadExact()
    {
        var first = new UpdateDraftArguments
        {
            DraftId = "draft-1",
            RunId = "run-1",
            Version = 2,
            ExpectedContentHash = "version-1-hash",
            Body = "approved\r\nbody",
            To = ["Second@Example.com", "first@example.com"],
            Cc = []
        };
        var equivalentRetry = new UpdateDraftArguments
        {
            DraftId = "draft-1",
            RunId = "run-1",
            Version = 2,
            ExpectedContentHash = "a retry may carry a transport-only value",
            Body = "approved\nbody",
            To = [" FIRST@example.com ", "second@example.com"],
            Cc = []
        };
        var conflictingRetry = new UpdateDraftArguments
        {
            DraftId = "draft-1",
            RunId = "run-1",
            Version = 2,
            Body = "different body",
            To = ["first@example.com", "second@example.com"],
            Cc = []
        };

        Assert.Equal(
            DraftUpdateRequestFingerprint.Compute(first),
            DraftUpdateRequestFingerprint.Compute(equivalentRetry));
        Assert.NotEqual(
            DraftUpdateRequestFingerprint.Compute(first),
            DraftUpdateRequestFingerprint.Compute(conflictingRetry));
    }

    [Fact]
    public void DraftCreateRequestFingerprintRejectsDraftIdReuseWithDifferentBody()
    {
        var first = new CreateReplyDraftArguments
        {
            DraftId = "draft-1",
            RunId = "run-1",
            Version = 1,
            EntryId = "source-entry",
            StoreId = "source-store",
            Body = "approved\r\nbody",
            ContentHash = "ABC123"
        };
        var equivalentRetry = new CreateReplyDraftArguments
        {
            DraftId = "draft-1",
            RunId = "run-1",
            Version = 1,
            EntryId = "source-entry",
            StoreId = "source-store",
            Body = "approved\nbody",
            ContentHash = "abc123"
        };
        var conflictingRetry = new CreateReplyDraftArguments
        {
            DraftId = "draft-1",
            RunId = "run-1",
            Version = 1,
            EntryId = "source-entry",
            StoreId = "source-store",
            Body = "different body",
            ContentHash = "abc123"
        };

        Assert.Equal(
            DraftCreateRequestFingerprint.Compute("draft-1", first),
            DraftCreateRequestFingerprint.Compute("draft-1", equivalentRetry));
        Assert.NotEqual(
            DraftCreateRequestFingerprint.Compute("draft-1", first),
            DraftCreateRequestFingerprint.Compute("draft-1", conflictingRetry));
    }

    private static ConnectorEventEnvelope Envelope(string id, DateTimeOffset receivedAt)
    {
        var mail = Snapshot(new OutlookLocator(id, "store", "Inbox"), $"<{id}@example.com>", receivedAt);
        return new ConnectorEventEnvelope(
            id,
            "connector",
            "mail.received",
            receivedAt,
            "test",
            mail,
            new ConnectorCheckpointHint("scope", receivedAt));
    }

    private static MailSnapshot Snapshot(
        OutlookLocator locator,
        string internetMessageId,
        DateTimeOffset? receivedAt = null) =>
        new(
            locator,
            internetMessageId,
            "conversation",
            "subject",
            "Sender",
            "sender@example.com",
            [],
            [],
            receivedAt ?? DateTimeOffset.UtcNow,
            null,
            true,
            locator.FolderPath ?? "",
            "body",
            null,
            []);

    private static DraftFingerprintInput FingerprintInput() => new(
        "Subject",
        ["person@example.com"],
        [],
        [],
        "plain",
        "Body",
        [new DraftAttachmentFingerprint(1, "report.txt", 10, null, "text/plain")]);

    public void Dispose()
    {
        if (Directory.Exists(_directory))
        {
            Directory.Delete(_directory, recursive: true);
        }
    }
}
