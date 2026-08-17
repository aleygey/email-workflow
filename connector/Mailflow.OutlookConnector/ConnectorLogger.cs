namespace Mailflow.OutlookConnector;

public sealed class ConnectorLogger : IDisposable
{
    private readonly object _gate = new();
    private readonly StreamWriter _writer;

    public ConnectorLogger(string path)
    {
        Path = path;
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path)!);
        _writer = new StreamWriter(new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite))
        {
            AutoFlush = true
        };
    }

    public string Path { get; }

    public void Info(string message) => Write("INF", message);
    public void Warn(string message) => Write("WRN", message);
    public void Error(string message, Exception? exception = null) =>
        Write("ERR", exception is null ? message : $"{message} {exception}");

    private void Write(string level, string message)
    {
        lock (_gate)
        {
            _writer.WriteLine($"{DateTimeOffset.UtcNow:O} [{level}] {message.ReplaceLineEndings(" ")}");
        }
    }

    public void Dispose() => _writer.Dispose();
}
