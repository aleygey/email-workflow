using System.Runtime.InteropServices;

namespace Mailflow.OutlookConnector;

// Minimal, independently declared numeric constants from the public Outlook
// object-model contract. The connector intentionally uses late-bound COM so a
// third-party repackaging of the Office PIA is not built into public artifacts.
internal enum OutlookDefaultFolder
{
    DeletedItems = 3,
    Outbox = 4,
    SentMail = 5,
    Inbox = 6,
    Drafts = 16
}

internal enum OutlookRecipientType
{
    To = 1,
    Cc = 2,
    Bcc = 3
}

internal enum OutlookBodyFormat
{
    Unspecified = 0,
    Plain = 1,
    Html = 2,
    RichText = 3
}

internal static class OutlookCom
{
    public const int MailItemClass = 43;

    public static object CreateApplication()
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("Classic Outlook COM automation requires Windows.");
        }

        var type = Type.GetTypeFromProgID("Outlook.Application", throwOnError: true)
            ?? throw new COMException("Classic Outlook is not registered under Outlook.Application.");
        return Activator.CreateInstance(type)
            ?? throw new COMException("Classic Outlook.Application could not be created.");
    }
}
