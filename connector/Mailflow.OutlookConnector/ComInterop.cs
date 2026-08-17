using System.Runtime.InteropServices;

namespace Mailflow.OutlookConnector;

internal static class ComInterop
{
    public static void Release(object? value)
    {
        if (value is null || !Marshal.IsComObject(value))
        {
            return;
        }

        try
        {
            Marshal.ReleaseComObject(value);
        }
        catch (InvalidComObjectException)
        {
            // Already released by another owner during shutdown.
        }
    }

    public static T? Try<T>(Func<T> operation, T? fallback = default)
    {
        try
        {
            return operation();
        }
        catch (COMException)
        {
            return fallback;
        }
    }

    public static string? GetStringProperty(object outlookItem, string schemaName)
    {
        object? accessor = null;
        try
        {
            dynamic item = outlookItem;
            accessor = item.PropertyAccessor;
            dynamic propertyAccessor = accessor;
            return propertyAccessor.GetProperty(schemaName)?.ToString();
        }
        catch (Exception exception) when (exception is COMException or Microsoft.CSharp.RuntimeBinder.RuntimeBinderException)
        {
            return null;
        }
        finally
        {
            Release(accessor);
        }
    }
}

internal static class OutlookDates
{
    public static DateTimeOffset FromOutlook(DateTime value)
    {
        if (value.Kind == DateTimeKind.Unspecified)
        {
            value = DateTime.SpecifyKind(value, DateTimeKind.Local);
        }

        return new DateTimeOffset(value).ToUniversalTime();
    }
}
