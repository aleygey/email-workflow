using System.Text.Json;
using System.Text.Encodings.Web;

namespace Mailflow.OutlookConnector;

public sealed class ConnectorConfiguration
{
    public string ConnectorId { get; set; } = $"outlook-{Environment.MachineName.ToLowerInvariant()}";
    public Uri CoreBaseUrl { get; set; } = new("http://127.0.0.1:8798");
    public string ConnectorToken { get; set; } = "";
    public string StateDirectory { get; set; } = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Mailflow",
        "OutlookConnector",
        "state");
    public string ExportDirectory { get; set; } = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Mailflow",
        "OutlookConnector",
        "exports");
    public int EventBatchSize { get; set; } = 5;
    public int CommandBatchSize { get; set; } = 5;
    public int CommandLeaseSeconds { get; set; } = 45;
    public int PollIntervalMilliseconds { get; set; } = 2_000;
    public int FolderPollIntervalMilliseconds { get; set; } = 5_000;
    public int HeartbeatIntervalSeconds { get; set; } = 30;
    public int HttpTimeoutSeconds { get; set; } = 20;
    public int StartupOverlapMinutes { get; set; } = 10;
    public int InitialLookbackMinutes { get; set; } = 1_440;
    public bool BaselineOnFirstRun { get; set; } = true;
    public int SearchScanLimit { get; set; } = 2_000;
    public int MaxSearchResults { get; set; } = 100;
    public long MaxAttachmentBytes { get; set; } = 25L * 1024L * 1024L;
    public int ExportRetentionHours { get; set; } = 24;
    public bool RequireApprovalTokenForSend { get; set; } = true;
    public List<FolderConfiguration> Folders { get; set; } = [new() { Path = "Inbox" }];
    public List<string> BlockedAttachmentExtensions { get; set; } =
    [
        ".ade", ".adp", ".app", ".bat", ".chm", ".cmd", ".com", ".cpl", ".exe", ".hta",
        ".ins", ".isp", ".jar", ".js", ".jse", ".lib", ".lnk", ".mde", ".msc", ".msp",
        ".mst", ".pif", ".ps1", ".scr", ".sct", ".shb", ".sys", ".vb", ".vbe", ".vbs",
        ".vxd", ".wsc", ".wsf", ".wsh"
    ];

    public static ConnectorConfiguration Load(string path)
    {
        if (!File.Exists(path))
        {
            throw new FileNotFoundException(
                "Configuration does not exist. Copy connector.example.json to this path and set connectorToken.",
                path);
        }

        var options = JsonDefaults.Options;
        var configuration = JsonSerializer.Deserialize<ConnectorConfiguration>(File.ReadAllText(path), options)
            ?? throw new InvalidDataException("Configuration was empty.");

        var environmentToken = Environment.GetEnvironmentVariable("MAILFLOW_CONNECTOR_TOKEN");
        if (!string.IsNullOrWhiteSpace(environmentToken))
        {
            configuration.ConnectorToken = environmentToken;
        }

        configuration.StateDirectory = ResolvePath(configuration.StateDirectory, path);
        configuration.ExportDirectory = ResolvePath(configuration.ExportDirectory, path);
        configuration.Validate();
        return configuration;
    }

    private static string ResolvePath(string value, string configPath)
    {
        value = Environment.ExpandEnvironmentVariables(value);
        return Path.GetFullPath(Path.IsPathRooted(value)
            ? value
            : Path.Combine(Path.GetDirectoryName(configPath)!, value));
    }

    private void Validate()
    {
        if (string.IsNullOrWhiteSpace(ConnectorId))
        {
            throw new InvalidDataException("connectorId is required.");
        }

        if (CoreBaseUrl.Scheme is not ("http" or "https"))
        {
            throw new InvalidDataException("coreBaseUrl must use http or https.");
        }

        if (CoreBaseUrl.Scheme == "http" && !CoreBaseUrl.IsLoopback)
        {
            throw new InvalidDataException("Plain HTTP is only accepted for a loopback coreBaseUrl. Use HTTPS remotely.");
        }

        if (string.IsNullOrWhiteSpace(ConnectorToken) || ConnectorToken.StartsWith("replace-", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidDataException("connectorToken must be set, or supplied via MAILFLOW_CONNECTOR_TOKEN.");
        }

        if (Folders.Count == 0 || Folders.Any(folder => string.IsNullOrWhiteSpace(folder.Path)))
        {
            throw new InvalidDataException("At least one Outlook folder path is required.");
        }

        EventBatchSize = Math.Clamp(EventBatchSize, 1, 500);
        CommandBatchSize = Math.Clamp(CommandBatchSize, 1, 25);
        CommandLeaseSeconds = Math.Clamp(CommandLeaseSeconds, 15, 300);
        PollIntervalMilliseconds = Math.Clamp(PollIntervalMilliseconds, 500, 60_000);
        FolderPollIntervalMilliseconds = Math.Clamp(FolderPollIntervalMilliseconds, 1_000, 300_000);
        HeartbeatIntervalSeconds = Math.Clamp(HeartbeatIntervalSeconds, 5, 600);
        MaxSearchResults = Math.Clamp(MaxSearchResults, 1, 500);
        SearchScanLimit = Math.Clamp(SearchScanLimit, MaxSearchResults, 20_000);
        ExportRetentionHours = Math.Clamp(ExportRetentionHours, 1, 24 * 30);
    }
}

public sealed class FolderConfiguration
{
    public string Path { get; set; } = "Inbox";
    public string? StoreName { get; set; }
}

internal static class JsonDefaults
{
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        PropertyNameCaseInsensitive = true,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = false
    };
}
