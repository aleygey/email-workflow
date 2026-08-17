using System.Text;
using System.Text.Json;

namespace Mailflow.OutlookConnector;

/// <summary>
/// An append-first local event spool. A successful core acknowledgement compacts the file.
/// A partially written final line is ignored on restart; earlier valid records remain available.
/// </summary>
public sealed class JsonlOutbox
{
    private readonly object _gate = new();
    private readonly string _path;
    private readonly ConnectorLogger _logger;
    private readonly Dictionary<string, ConnectorEventEnvelope> _pending = new(StringComparer.Ordinal);

    public JsonlOutbox(string path, ConnectorLogger logger)
    {
        _path = path;
        _logger = logger;
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        Load();
    }

    public int Count
    {
        get
        {
            lock (_gate)
            {
                return _pending.Count;
            }
        }
    }

    public bool Append(ConnectorEventEnvelope envelope)
    {
        lock (_gate)
        {
            if (_pending.ContainsKey(envelope.EventId))
            {
                return false;
            }

            var line = JsonSerializer.Serialize(envelope, JsonDefaults.Options);
            using (var stream = new FileStream(_path, FileMode.Append, FileAccess.Write, FileShare.Read))
            using (var writer = new StreamWriter(stream, new UTF8Encoding(false)))
            {
                writer.WriteLine(line);
                writer.Flush();
                stream.Flush(flushToDisk: true);
            }

            _pending.Add(envelope.EventId, envelope);
            return true;
        }
    }

    public IReadOnlyList<ConnectorEventEnvelope> Peek(int count)
    {
        lock (_gate)
        {
            return _pending.Values.Take(count).ToArray();
        }
    }

    public IReadOnlyList<ConnectorEventEnvelope> Acknowledge(IEnumerable<string> eventIds)
    {
        lock (_gate)
        {
            var acknowledged = new List<ConnectorEventEnvelope>();
            foreach (var eventId in eventIds.Distinct(StringComparer.Ordinal))
            {
                if (_pending.Remove(eventId, out var envelope))
                {
                    acknowledged.Add(envelope);
                }
            }

            if (acknowledged.Count > 0)
            {
                Rewrite();
            }

            return acknowledged;
        }
    }

    private void Load()
    {
        if (!File.Exists(_path))
        {
            return;
        }

        var lineNumber = 0;
        foreach (var line in File.ReadLines(_path))
        {
            lineNumber++;
            if (string.IsNullOrWhiteSpace(line))
            {
                continue;
            }

            try
            {
                var envelope = JsonSerializer.Deserialize<ConnectorEventEnvelope>(line, JsonDefaults.Options);
                if (envelope is not null)
                {
                    _pending[envelope.EventId] = envelope;
                }
            }
            catch (JsonException exception)
            {
                _logger.Warn($"Ignoring invalid outbox line {lineNumber}: {exception.Message}");
            }
        }
    }

    private void Rewrite()
    {
        var temporaryPath = $"{_path}.{Guid.NewGuid():N}.tmp";
        try
        {
            using (var stream = new FileStream(temporaryPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            using (var writer = new StreamWriter(stream, new UTF8Encoding(false)))
            {
                foreach (var envelope in _pending.Values)
                {
                    writer.WriteLine(JsonSerializer.Serialize(envelope, JsonDefaults.Options));
                }

                writer.Flush();
                stream.Flush(flushToDisk: true);
            }

            File.Move(temporaryPath, _path, overwrite: true);
        }
        finally
        {
            if (File.Exists(temporaryPath))
            {
                File.Delete(temporaryPath);
            }
        }
    }
}
