using System.Security.Cryptography;
using System.Text;
using System.Windows.Forms;

namespace Mailflow.OutlookConnector;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        var configPath = CommandLine.GetConfigPath(args);
        ConnectorConfiguration config;

        try
        {
            config = ConnectorConfiguration.Load(configPath);
        }
        catch (Exception exception)
        {
            MessageBox.Show(
                $"Mailflow Outlook Connector could not load its configuration.\n\n{exception.Message}\n\nPath: {configPath}",
                "Mailflow Outlook Connector",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            return;
        }

        Directory.CreateDirectory(config.StateDirectory);
        using var logger = new ConnectorLogger(Path.Combine(config.StateDirectory, "connector.log"));
        using var instance = new Mutex(true, SingleInstanceName(config.ConnectorId), out var createdNew);
        if (!createdNew)
        {
            logger.Info("A connector instance is already running; exiting.");
            return;
        }

        System.Windows.Forms.Application.SetHighDpiMode(HighDpiMode.SystemAware);
        System.Windows.Forms.Application.EnableVisualStyles();
        System.Windows.Forms.Application.SetCompatibleTextRenderingDefault(false);

        try
        {
            using var context = new ConnectorApplicationContext(config, logger);
            System.Windows.Forms.Application.Run(context);
        }
        catch (Exception exception)
        {
            logger.Error("Connector terminated unexpectedly.", exception);
            MessageBox.Show(
                $"Mailflow Outlook Connector stopped unexpectedly.\n\n{exception.Message}\n\nSee {logger.Path}",
                "Mailflow Outlook Connector",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
        }
    }

    private static string SingleInstanceName(string connectorId)
    {
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(connectorId));
        return $"Local\\Mailflow.OutlookConnector.{Convert.ToHexString(bytes.AsSpan(0, 12))}";
    }
}

internal static class CommandLine
{
    public static string GetConfigPath(IReadOnlyList<string> args)
    {
        for (var index = 0; index < args.Count - 1; index++)
        {
            if (string.Equals(args[index], "--config", StringComparison.OrdinalIgnoreCase))
            {
                return Path.GetFullPath(Environment.ExpandEnvironmentVariables(args[index + 1]));
            }
        }

        return Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Mailflow",
            "OutlookConnector",
            "connector.json");
    }
}
