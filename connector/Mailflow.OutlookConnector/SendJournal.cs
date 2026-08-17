using System.Text.Json;
using System.Text;

namespace Mailflow.OutlookConnector;

public sealed class SendJournal
{
    private readonly object _gate = new();
    private readonly string _path;
    private readonly Dictionary<string, SendJournalEntry> _latest = new(StringComparer.Ordinal);

    public SendJournal(string path)
    {
        _path = path;
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        if (!File.Exists(path))
        {
            return;
        }

        foreach (var line in File.ReadLines(path))
        {
            try
            {
                var entry = JsonSerializer.Deserialize<SendJournalEntry>(line, JsonDefaults.Options);
                if (entry is not null)
                {
                    _latest[entry.DraftId] = entry;
                }
            }
            catch (JsonException)
            {
                // The append-only journal tolerates a torn final record.
            }
        }
    }

    public SendJournalEntry? Get(string draftId)
    {
        lock (_gate)
        {
            return _latest.GetValueOrDefault(draftId);
        }
    }

    public void Record(string draftId, string commandId, string state, string? entryId, string? storeId)
    {
        var entry = new SendJournalEntry(draftId, commandId, state, entryId, storeId, DateTimeOffset.UtcNow);
        lock (_gate)
        {
            using (var stream = new FileStream(_path, FileMode.Append, FileAccess.Write, FileShare.Read))
            using (var writer = new StreamWriter(stream, new UTF8Encoding(false)))
            {
                writer.WriteLine(JsonSerializer.Serialize(entry, JsonDefaults.Options));
                writer.Flush();
                stream.Flush(flushToDisk: true);
            }

            _latest[draftId] = entry;
        }
    }
}

public sealed record SendJournalEntry(
    string DraftId,
    string CommandId,
    string State,
    string? EntryId,
    string? StoreId,
    DateTimeOffset RecordedAt);
