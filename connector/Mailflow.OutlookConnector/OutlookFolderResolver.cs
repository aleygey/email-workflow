using System.Runtime.InteropServices;

namespace Mailflow.OutlookConnector;

internal static class OutlookFolderResolver
{
    public static object Resolve(
        object sessionObject,
        string path,
        string? configuredStoreName = null)
    {
        dynamic session = sessionObject;
        var parts = path.Trim().Trim('\\', '/').Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0)
        {
            throw new ConnectorCommandException("folder_not_found", "Outlook folder path is empty.");
        }

        object current;
        var offset = 0;

        if (!string.IsNullOrWhiteSpace(configuredStoreName))
        {
            current = FindStoreRoot(session, configuredStoreName);
            if (string.Equals(SafeName(current), parts[0], StringComparison.OrdinalIgnoreCase))
            {
                offset = 1;
            }
        }
        else if (TryDefaultFolder(parts[0], out var defaultFolder))
        {
            current = session.GetDefaultFolder((int)defaultFolder);
            offset = 1;
        }
        else
        {
            object? store = null;
            try
            {
                store = session.DefaultStore;
                dynamic outlookStore = store;
                current = outlookStore.GetRootFolder();
                if (string.Equals(SafeName(current), parts[0], StringComparison.OrdinalIgnoreCase))
                {
                    offset = 1;
                }
            }
            finally
            {
                ComInterop.Release(store);
            }
        }

        try
        {
            for (var index = offset; index < parts.Length; index++)
            {
                var next = FindChild(current, parts[index]);
                ComInterop.Release(current);
                current = next;
            }

            return current;
        }
        catch
        {
            ComInterop.Release(current);
            throw;
        }
    }

    private static object FindStoreRoot(object sessionObject, string storeName)
    {
        dynamic session = sessionObject;
        object? roots = null;
        try
        {
            roots = session.Folders;
            dynamic outlookRoots = roots;
            for (var index = 1; index <= (int)outlookRoots.Count; index++)
            {
                object? candidate = null;
                try
                {
                    candidate = outlookRoots[index];
                    if (!string.Equals(SafeName(candidate), storeName, StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    var result = candidate;
                    candidate = null;
                    return result;
                }
                finally
                {
                    ComInterop.Release(candidate);
                }
            }
        }
        finally
        {
            ComInterop.Release(roots);
        }

        throw new ConnectorCommandException("folder_not_found", $"Outlook store '{storeName}' was not found.");
    }

    private static object FindChild(object parentObject, string name)
    {
        dynamic parent = parentObject;
        object? children = null;
        try
        {
            children = parent.Folders;
            dynamic outlookChildren = children;
            for (var index = 1; index <= (int)outlookChildren.Count; index++)
            {
                object? candidate = null;
                try
                {
                    candidate = outlookChildren[index];
                    if (!string.Equals(SafeName(candidate), name, StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    var result = candidate;
                    candidate = null;
                    return result;
                }
                finally
                {
                    ComInterop.Release(candidate);
                }
            }
        }
        finally
        {
            ComInterop.Release(children);
        }

        throw new ConnectorCommandException(
            "folder_not_found",
            $"Outlook folder '{name}' does not exist below '{SafeName(parentObject)}'.");
    }

    private static bool TryDefaultFolder(string value, out OutlookDefaultFolder folder)
    {
        switch (value.Trim().ToLowerInvariant())
        {
            case "inbox":
                folder = OutlookDefaultFolder.Inbox;
                return true;
            case "drafts":
                folder = OutlookDefaultFolder.Drafts;
                return true;
            case "sent":
            case "sent items":
                folder = OutlookDefaultFolder.SentMail;
                return true;
            case "outbox":
                folder = OutlookDefaultFolder.Outbox;
                return true;
            case "deleted items":
                folder = OutlookDefaultFolder.DeletedItems;
                return true;
            default:
                folder = default;
                return false;
        }
    }

    private static string SafeName(object folderObject)
    {
        try
        {
            dynamic folder = folderObject;
            return folder.Name;
        }
        catch (COMException)
        {
            return "";
        }
    }
}
