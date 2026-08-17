using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Mailflow.OutlookConnector;

/// <summary>
/// Owns all Outlook RCWs and is only called from the WinForms STA thread.
/// </summary>
internal sealed class OutlookSessionHost : IDisposable
{
    private readonly ConnectorConfiguration _configuration;
    private readonly JsonlOutbox _outbox;
    private readonly CheckpointStore _checkpoints;
    private readonly ConnectorLogger _logger;
    private readonly SendJournal _sendJournal;
    private readonly List<FolderSubscription> _subscriptions = [];
    private object? _application;
    private object? _session;
    private OutlookApplicationQuitSubscription? _quitSubscription;
    private OutlookCommandExecutor? _commands;
    private volatile bool _connected;
    private bool _disconnectRequested;
    private int _reconnectFailures;
    private DateTimeOffset _nextReconnectAt = DateTimeOffset.MinValue;
    private DateTimeOffset _nextFolderPollAt = DateTimeOffset.MinValue;
    private string? _outlookVersion;
    private bool _disposed;

    public OutlookSessionHost(
        ConnectorConfiguration configuration,
        JsonlOutbox outbox,
        CheckpointStore checkpoints,
        SendJournal sendJournal,
        ConnectorLogger logger)
    {
        _configuration = configuration;
        _outbox = outbox;
        _checkpoints = checkpoints;
        _logger = logger;

        _sendJournal = sendJournal;
        TryReconnect();
    }

    public string? OutlookVersion => _outlookVersion;
    public bool IsConnected => _connected && !_disposed;

    public void PumpPendingReads()
    {
        AssertSta();
        if (_disconnectRequested)
        {
            DisconnectFromOutlook();
        }

        if (!IsConnected)
        {
            TryReconnect();
            return;
        }

        if (!IsClassicOutlookRunning())
        {
            _logger.Warn("Classic Outlook exited; the tray connector is waiting for it to restart.");
            _nextReconnectAt = DateTimeOffset.UtcNow.AddSeconds(2);
            DisconnectFromOutlook();
            return;
        }

        if (DateTimeOffset.UtcNow < _nextFolderPollAt)
        {
            return;
        }

        try
        {
            foreach (var subscription in _subscriptions)
            {
                RecoverFolder(subscription, "outlook-classic-poll");
            }

            _nextFolderPollAt = DateTimeOffset.UtcNow.AddMilliseconds(
                _configuration.FolderPollIntervalMilliseconds);
        }
        catch (Exception exception) when (exception is COMException or InvalidComObjectException)
        {
            _logger.Warn($"Classic Outlook COM polling disconnected: {exception.Message}");
            _nextReconnectAt = DateTimeOffset.UtcNow.AddSeconds(2);
            DisconnectFromOutlook();
        }
    }

    public CommandExecutionResult Execute(LeasedCommand command)
    {
        AssertSta();
        return _commands?.Execute(command) ??
               CommandExecutionResult.Failure(
                   "outlook_disconnected",
                   "Classic Outlook is not connected; the command remains safe to retry after reconnection.",
                   retryable: true);
    }

    private void TryReconnect()
    {
        AssertSta();
        if (_disposed || IsConnected || DateTimeOffset.UtcNow < _nextReconnectAt)
        {
            return;
        }

        if (!IsClassicOutlookRunning())
        {
            _nextReconnectAt = DateTimeOffset.UtcNow.AddSeconds(5);
            return;
        }

        try
        {
            _application = OutlookCom.CreateApplication();
            dynamic application = _application;
            _quitSubscription = OutlookApplicationQuitSubscription.Subscribe(_application, OnOutlookQuit);
            _session = application.GetNamespace("MAPI");
            _commands = new OutlookCommandExecutor(_session, _configuration, _sendJournal, _logger);
            SubscribeFoldersAndRecover();
            _outlookVersion = ComInterop.Try(() => (string)application.Version) ?? _outlookVersion;
            _reconnectFailures = 0;
            _nextReconnectAt = DateTimeOffset.MinValue;
            _disconnectRequested = false;
            _connected = true;
            _nextFolderPollAt = DateTimeOffset.UtcNow.AddMilliseconds(
                _configuration.FolderPollIntervalMilliseconds);
            _logger.Info($"Connected to classic Outlook {_outlookVersion ?? "unknown"}; watching {_subscriptions.Count} folder(s).");
        }
        catch (Exception exception)
        {
            DisconnectFromOutlook();
            _reconnectFailures++;
            var delay = Math.Min(60, 2 * (int)Math.Pow(2, Math.Min(_reconnectFailures - 1, 5)));
            _nextReconnectAt = DateTimeOffset.UtcNow.AddSeconds(delay);
            if (_reconnectFailures == 1 || _reconnectFailures % 5 == 0)
            {
                _logger.Warn($"Could not connect to classic Outlook; retrying in {delay}s: {exception.Message}");
            }
        }
    }

    private void DisconnectFromOutlook()
    {
        _connected = false;
        _disconnectRequested = false;
        _commands = null;

        _quitSubscription?.Dispose();
        _quitSubscription = null;

        foreach (var subscription in _subscriptions)
        {
            try
            {
                subscription.Dispose();
            }
            catch (Exception exception) when (exception is COMException or InvalidComObjectException)
            {
                _logger.Warn($"Outlook folder polling source was already disconnected: {exception.Message}");
            }
        }

        _subscriptions.Clear();
        ComInterop.Release(_session);
        ComInterop.Release(_application);
        _session = null;
        _application = null;
    }

    private void OnOutlookQuit()
    {
        _logger.Info("Classic Outlook raised ApplicationEvents_11.Quit; the tray connector will remain open and reconnect later.");
        _disconnectRequested = true;
        _nextReconnectAt = DateTimeOffset.UtcNow.AddSeconds(2);
    }

    private static bool IsClassicOutlookRunning()
    {
        var processes = Process.GetProcessesByName("OUTLOOK");
        try
        {
            return processes.Length > 0;
        }
        finally
        {
            foreach (var process in processes)
            {
                process.Dispose();
            }
        }
    }

    private void SubscribeFoldersAndRecover()
    {
        var session = _session ?? throw new InvalidOperationException("Outlook is not connected.");
        foreach (var folderConfiguration in _configuration.Folders)
        {
            object? folder = null;
            FolderSubscription? subscription = null;
            try
            {
                folder = OutlookFolderResolver.Resolve(session, folderConfiguration.Path, folderConfiguration.StoreName);
                subscription = new FolderSubscription(folder, folderConfiguration);
                folder = null; // ownership transferred to the strong-reference subscription
                RecoverFolder(subscription, "outlook-classic-recovery");
                _subscriptions.Add(subscription);
                subscription = null;
            }
            catch (Exception exception)
            {
                _logger.Error($"Could not open Outlook folder '{folderConfiguration.Path}' for polling.", exception);
            }
            finally
            {
                subscription?.Dispose();
                ComInterop.Release(folder);
            }
        }

        if (_subscriptions.Count == 0)
        {
            throw new InvalidOperationException("None of the configured Outlook folders could be opened.");
        }
    }

    private void RecoverFolder(FolderSubscription subscription, string source)
    {
        var scanStarted = DateTimeOffset.UtcNow;
        var checkpoint = _checkpoints.Get(subscription.Scope);
        if (checkpoint is null && _configuration.BaselineOnFirstRun)
        {
            _checkpoints.Advance(subscription.Scope, scanStarted);
            _logger.Info($"Established first-run baseline for {subscription.Scope} at {scanStarted:O}.");
            return;
        }

        var start = checkpoint is null
            ? scanStarted.AddMinutes(-_configuration.InitialLookbackMinutes)
            : checkpoint.Value.AddMinutes(-_configuration.StartupOverlapMinutes);

        var found = 0;
        dynamic items = subscription.Items;
        items.Sort("[ReceivedTime]", true);
        var count = Math.Min((int)items.Count, _configuration.SearchScanLimit);
        for (var index = 1; index <= count; index++)
        {
            object? item = null;
            object? mail = null;
            try
            {
                item = items[index];
                mail = AsMailItem(item);
                if (mail is null)
                {
                    continue;
                }

                dynamic outlookMail = mail;
                var received = OutlookDates.FromOutlook((DateTime)outlookMail.ReceivedTime);
                if (received < start)
                {
                    break;
                }

                var snapshot = OutlookDataMapper.Map(mail, includeBody: true);
                var envelope = new ConnectorEventEnvelope(
                    ConnectorEventEnvelope.StableEventId(_configuration.ConnectorId, snapshot),
                    _configuration.ConnectorId,
                    "mail.received",
                    DateTimeOffset.UtcNow,
                    source,
                    snapshot,
                    new ConnectorCheckpointHint(subscription.Scope, snapshot.ReceivedAt));
                if (_outbox.Append(envelope))
                {
                    found++;
                }
            }
            catch (COMException exception)
            {
                _logger.Warn($"Skipped an item while polling {subscription.Scope}: {exception.Message}");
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

        if (found > 0 || source.EndsWith("recovery", StringComparison.Ordinal))
        {
            _logger.Info($"Outlook polling for {subscription.Scope} queued {found} event(s) since {start:O}.");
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

    internal static string Scope(string? storeId, string? folderPath) => $"{storeId ?? "default"}|{folderPath ?? "unknown"}";

    private static void AssertSta()
    {
        if (Thread.CurrentThread.GetApartmentState() != ApartmentState.STA)
        {
            throw new InvalidOperationException("Outlook COM operations must run on the connector STA thread.");
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }

        _disposed = true;
        DisconnectFromOutlook();
    }
}

internal sealed class FolderSubscription : IDisposable
{
    public FolderSubscription(
        object folder,
        FolderConfiguration configuration)
    {
        Folder = folder;
        Configuration = configuration;
        dynamic outlookFolder = folder;
        Items = outlookFolder.Items;
        StoreId = ComInterop.Try(() => (string)outlookFolder.StoreID) ?? "";
        FullPath = ComInterop.Try(() => (string)outlookFolder.FullFolderPath) ?? configuration.Path;
        Scope = OutlookSessionHost.Scope(StoreId, FullPath);
    }

    public object Folder { get; }
    public object Items { get; }
    public FolderConfiguration Configuration { get; }
    public string StoreId { get; }
    public string FullPath { get; }
    public string Scope { get; }

    public void Dispose()
    {
        ComInterop.Release(Items);
        ComInterop.Release(Folder);
    }
}
