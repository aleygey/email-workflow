using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing;
using System.Reflection;
using System.Windows.Forms;

namespace Mailflow.OutlookConnector;

internal sealed class ConnectorApplicationContext : ApplicationContext
{
    private readonly ConnectorConfiguration _configuration;
    private readonly ConnectorLogger _logger;
    private readonly JsonlOutbox _outbox;
    private readonly CheckpointStore _checkpoints;
    private readonly CoreConnectorClient _core;
    private readonly OutlookSessionHost _outlook;
    private readonly ConcurrentQueue<LeasedCommand> _commands = new();
    private readonly ConcurrentQueue<CommandCompletionRequest> _completions = new();
    private readonly HashSet<string> _inFlight = new(StringComparer.Ordinal);
    private readonly object _inFlightGate = new();
    private readonly CancellationTokenSource _stopping = new();
    private readonly System.Windows.Forms.Timer _staTimer;
    private readonly NotifyIcon _trayIcon;
    private readonly Task _networkWorker;
    private readonly DateTimeOffset _startedAt = DateTimeOffset.UtcNow;
    private readonly string _version;
    private bool _disposed;

    public ConnectorApplicationContext(ConnectorConfiguration configuration, ConnectorLogger logger)
    {
        _configuration = configuration;
        _logger = logger;
        _version = Assembly.GetExecutingAssembly().GetName().Version?.ToString() ?? "0.1.0";

        Directory.CreateDirectory(configuration.StateDirectory);
        Directory.CreateDirectory(configuration.ExportDirectory);
        _outbox = new JsonlOutbox(Path.Combine(configuration.StateDirectory, "events.jsonl"), logger);
        _checkpoints = new CheckpointStore(Path.Combine(configuration.StateDirectory, "checkpoints.json"));
        var sendJournal = new SendJournal(Path.Combine(configuration.StateDirectory, "send-journal.jsonl"));
        _core = new CoreConnectorClient(configuration);
        _outlook = new OutlookSessionHost(configuration, _outbox, _checkpoints, sendJournal, logger);

        _trayIcon = CreateTrayIcon();
        _staTimer = new System.Windows.Forms.Timer { Interval = 250 };
        _staTimer.Tick += OnStaTick;
        _staTimer.Start();
        _networkWorker = Task.Run(() => NetworkLoopAsync(_stopping.Token));
        _logger.Info($"Connector {_configuration.ConnectorId} started with {_outbox.Count} pending outbox event(s).");
    }

    private NotifyIcon CreateTrayIcon()
    {
        var status = new ToolStripMenuItem("Status", null, (_, _) => ShowStatus());
        var openState = new ToolStripMenuItem("Open state folder", null, (_, _) => OpenStateFolder());
        var exit = new ToolStripMenuItem("Exit", null, (_, _) => ExitThread());
        var menu = new ContextMenuStrip();
        menu.Items.AddRange([status, openState, new ToolStripSeparator(), exit]);

        return new NotifyIcon
        {
            Icon = SystemIcons.Information,
            Text = "Mailflow Outlook Connector",
            ContextMenuStrip = menu,
            Visible = true
        };
    }

    private void OnStaTick(object? sender, EventArgs eventArgs)
    {
        try
        {
            _outlook.PumpPendingReads();
            if (_outlook.IsConnected && _commands.TryDequeue(out var command))
            {
                var result = command.LeaseExpiresAt is not null && command.LeaseExpiresAt <= DateTimeOffset.UtcNow
                    ? CommandExecutionResult.Failure("lease_expired", "Command lease expired before Outlook execution.", retryable: true)
                    : _outlook.Execute(command);
                _completions.Enqueue(new CommandCompletionRequest(
                    _configuration.ConnectorId,
                    command.CommandId,
                    result.Status,
                    result.Result,
                    result.Error,
                    DateTimeOffset.UtcNow));
            }
        }
        catch (Exception exception)
        {
            _logger.Error("STA work pump failed.", exception);
        }
    }

    private async Task NetworkLoopAsync(CancellationToken cancellationToken)
    {
        var nextHeartbeat = DateTimeOffset.MinValue;
        var nextExportCleanup = DateTimeOffset.MinValue;
        var consecutiveFailures = 0;
        while (!cancellationToken.IsCancellationRequested)
        {
            if (DateTimeOffset.UtcNow >= nextExportCleanup)
            {
                CleanupExpiredExports();
                nextExportCleanup = DateTimeOffset.UtcNow.AddHours(1);
            }

            try
            {
                await UploadEventsAsync(cancellationToken);
                await UploadCompletionsAsync(cancellationToken);
                if (_outlook.IsConnected)
                {
                    await LeaseCommandsAsync(cancellationToken);
                }

                if (DateTimeOffset.UtcNow >= nextHeartbeat)
                {
                    await _core.SendHeartbeatAsync(CreateHeartbeat(
                        _outlook.IsConnected ? "connected" : "disconnected"), cancellationToken);
                    nextHeartbeat = DateTimeOffset.UtcNow.AddSeconds(_configuration.HeartbeatIntervalSeconds);
                }

                if (consecutiveFailures > 0)
                {
                    _logger.Info($"Core synchronization recovered after {consecutiveFailures} failed attempt(s).");
                    consecutiveFailures = 0;
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception exception)
            {
                consecutiveFailures++;
                if (consecutiveFailures == 1 || consecutiveFailures % 10 == 0)
                {
                    _logger.Warn($"Core synchronization failed ({consecutiveFailures}); local queues remain durable: {exception.Message}");
                }
            }

            try
            {
                var delay = consecutiveFailures == 0
                    ? _configuration.PollIntervalMilliseconds
                    : Math.Min(
                        30_000,
                        _configuration.PollIntervalMilliseconds * (int)Math.Pow(2, Math.Min(consecutiveFailures - 1, 4)));
                await Task.Delay(delay, cancellationToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    private async Task UploadEventsAsync(CancellationToken cancellationToken)
    {
        var batch = _outbox.Peek(_configuration.EventBatchSize);
        if (batch.Count == 0)
        {
            return;
        }

        var acceptedIds = await _core.PostEventsAsync(batch, cancellationToken);
        var acknowledged = _outbox.Acknowledge(acceptedIds);
        foreach (var envelope in acknowledged)
        {
            _checkpoints.Advance(envelope.Checkpoint.Scope, envelope.Checkpoint.ReceivedAt);
        }

        _logger.Info($"Core acknowledged {acknowledged.Count} mail event(s); {_outbox.Count} remain.");
    }

    private async Task UploadCompletionsAsync(CancellationToken cancellationToken)
    {
        while (_completions.TryDequeue(out var completion))
        {
            try
            {
                await _core.CompleteCommandAsync(completion, cancellationToken);
                lock (_inFlightGate)
                {
                    _inFlight.Remove(completion.CommandId);
                }
            }
            catch
            {
                _completions.Enqueue(completion);
                throw;
            }
        }
    }

    private async Task LeaseCommandsAsync(CancellationToken cancellationToken)
    {
        int capacity;
        lock (_inFlightGate)
        {
            capacity = _configuration.CommandBatchSize - _inFlight.Count;
        }

        if (capacity <= 0)
        {
            return;
        }

        var commands = await _core.LeaseCommandsAsync(capacity, cancellationToken);
        foreach (var command in commands.Take(capacity))
        {
            lock (_inFlightGate)
            {
                if (!_inFlight.Add(command.CommandId))
                {
                    continue;
                }
            }

            _commands.Enqueue(command);
        }
    }

    private void ShowStatus()
    {
        int commands;
        lock (_inFlightGate)
        {
            commands = _inFlight.Count;
        }

        MessageBox.Show(
            $"Connector: {_configuration.ConnectorId}\n" +
            $"Core: {_configuration.CoreBaseUrl}\n" +
            $"Outlook: {(_outlook.IsConnected ? "connected" : "waiting")} ({_outlook.OutlookVersion ?? "unknown"})\n" +
            $"Pending events: {_outbox.Count}\n" +
            $"Leased commands: {commands}\n" +
            $"State: {_configuration.StateDirectory}",
            "Mailflow Outlook Connector",
            MessageBoxButtons.OK,
            MessageBoxIcon.Information);
    }

    private void OpenStateFolder()
    {
        try
        {
            Process.Start(new ProcessStartInfo(_configuration.StateDirectory) { UseShellExecute = true });
        }
        catch (Exception exception)
        {
            _logger.Warn($"Could not open the state folder: {exception.Message}");
        }
    }

    private void CleanupExpiredExports()
    {
        var root = new DirectoryInfo(Path.GetFullPath(_configuration.ExportDirectory));
        if (!root.Exists)
        {
            return;
        }

        var cutoff = DateTime.UtcNow.AddHours(-_configuration.ExportRetentionHours);
        try
        {
            foreach (var directory in root.EnumerateDirectories())
            {
                try
                {
                    if (directory.LastWriteTimeUtc < cutoff)
                    {
                        directory.Delete(recursive: true);
                    }
                }
                catch (IOException exception)
                {
                    _logger.Warn($"Could not expire attachment export '{directory.Name}': {exception.Message}");
                }
                catch (UnauthorizedAccessException exception)
                {
                    _logger.Warn($"Could not expire attachment export '{directory.Name}': {exception.Message}");
                }
            }
        }
        catch (IOException exception)
        {
            _logger.Warn($"Could not enumerate attachment exports: {exception.Message}");
        }
        catch (UnauthorizedAccessException exception)
        {
            _logger.Warn($"Could not enumerate attachment exports: {exception.Message}");
        }
    }

    protected override void ExitThreadCore()
    {
        Dispose();
        base.ExitThreadCore();
    }

    protected override void Dispose(bool disposing)
    {
        if (!disposing || _disposed)
        {
            base.Dispose(disposing);
            return;
        }

        _disposed = true;
        _staTimer.Stop();
        _staTimer.Tick -= OnStaTick;
        _stopping.Cancel();
        try
        {
            _networkWorker.Wait(TimeSpan.FromSeconds(5));
        }
        catch (AggregateException exception) when (exception.InnerExceptions.All(item => item is TaskCanceledException))
        {
            // Expected on shutdown.
        }

        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            _core.SendHeartbeatAsync(CreateHeartbeat("offline"), timeout.Token).GetAwaiter().GetResult();
        }
        catch (Exception exception)
        {
            _logger.Warn($"Could not send final offline heartbeat: {exception.Message}");
        }

        _outlook.Dispose();
        _core.Dispose();
        _trayIcon.Visible = false;
        _trayIcon.ContextMenuStrip?.Dispose();
        _trayIcon.Dispose();
        _staTimer.Dispose();
        _stopping.Dispose();
        _logger.Info("Connector stopped.");
        base.Dispose(disposing);
    }

    private HeartbeatRequest CreateHeartbeat(string status) => new(
        _configuration.ConnectorId,
        status,
        _version,
        Environment.MachineName,
        $"{Environment.UserDomainName}\\{Environment.UserName}",
        _outbox.Count,
        _startedAt,
        DateTimeOffset.UtcNow,
        _outlook.OutlookVersion);
}
