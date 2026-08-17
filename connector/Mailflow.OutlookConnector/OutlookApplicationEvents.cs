using System.Runtime.InteropServices;

namespace Mailflow.OutlookConnector;

/// <summary>
/// Minimal connection-point binding for the public Outlook
/// ApplicationEvents_11 dispatch interface. It replaces the PIA-generated
/// ApplicationEvents_11_Event wrapper without redistributing that assembly.
/// </summary>
internal sealed class OutlookApplicationQuitSubscription : IDisposable
{
    // DIID_ApplicationEvents_11 and its Quit DISPID from the Outlook object model.
    private static readonly Guid ApplicationEvents11Id = new("0006302C-0000-0000-C000-000000000046");
    private const int QuitDispatchId = 61447;

    private object? _application;
    private Action? _handler;

    private OutlookApplicationQuitSubscription(object application, Action handler)
    {
        _application = application;
        _handler = handler;
    }

    public static OutlookApplicationQuitSubscription Subscribe(object application, Action handler)
    {
        ArgumentNullException.ThrowIfNull(application);
        ArgumentNullException.ThrowIfNull(handler);
        if (!Marshal.IsComObject(application))
        {
            throw new ArgumentException("The Outlook application must be a COM object.", nameof(application));
        }

        ComEventsHelper.Combine(application, ApplicationEvents11Id, QuitDispatchId, handler);
        return new OutlookApplicationQuitSubscription(application, handler);
    }

    public void Dispose()
    {
        var application = Interlocked.Exchange(ref _application, null);
        var handler = Interlocked.Exchange(ref _handler, null);
        if (application is null || handler is null)
        {
            return;
        }

        try
        {
            ComEventsHelper.Remove(application, ApplicationEvents11Id, QuitDispatchId, handler);
        }
        catch (Exception exception) when (exception is COMException or InvalidComObjectException)
        {
            // Outlook may already have torn down the connection point during Quit.
        }
    }
}
