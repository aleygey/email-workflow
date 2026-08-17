using System.Text.Json;

namespace Mailflow.OutlookConnector;

public sealed class CheckpointStore
{
    private readonly object _gate = new();
    private readonly string _path;
    private Dictionary<string, DateTimeOffset> _checkpoints;

    public CheckpointStore(string path)
    {
        _path = path;
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        _checkpoints = Load(path);
    }

    public DateTimeOffset? Get(string scope)
    {
        lock (_gate)
        {
            return _checkpoints.TryGetValue(scope, out var value) ? value : null;
        }
    }

    public void Advance(string scope, DateTimeOffset value)
    {
        lock (_gate)
        {
            if (_checkpoints.TryGetValue(scope, out var current) && current >= value)
            {
                return;
            }

            _checkpoints[scope] = value;
            Save();
        }
    }

    private static Dictionary<string, DateTimeOffset> Load(string path)
    {
        if (!File.Exists(path))
        {
            return new(StringComparer.OrdinalIgnoreCase);
        }

        try
        {
            return JsonSerializer.Deserialize<Dictionary<string, DateTimeOffset>>(
                       File.ReadAllText(path), JsonDefaults.Options)
                   ?? new(StringComparer.OrdinalIgnoreCase);
        }
        catch (JsonException)
        {
            return new(StringComparer.OrdinalIgnoreCase);
        }
    }

    private void Save()
    {
        var temporaryPath = $"{_path}.{Guid.NewGuid():N}.tmp";
        File.WriteAllText(temporaryPath, JsonSerializer.Serialize(_checkpoints, JsonDefaults.Options));
        File.Move(temporaryPath, _path, overwrite: true);
    }
}
