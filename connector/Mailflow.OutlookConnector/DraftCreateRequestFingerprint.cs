using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Mailflow.OutlookConnector;

/// <summary>
/// Identifies the logical request that originally created an Outlook draft so
/// a retried command cannot silently reuse the same MailflowDraftId for a
/// different subject or body.
/// </summary>
public static class DraftCreateRequestFingerprint
{
    public const string Schema = "mailflow-draft-create-v1";

    public static string Compute(string effectiveDraftId, CreateReplyDraftArguments input)
    {
        var locator = input.ResolveLocator();
        var canonical = new
        {
            schema = Schema,
            draftId = effectiveDraftId.Trim(),
            runId = NormalizeOptional(input.RunId),
            version = Math.Max(1, input.Version ?? 1),
            source = new
            {
                entryId = locator.EntryId.Trim(),
                storeId = NormalizeOptional(locator.StoreId)
            },
            subject = NormalizeNullableText(input.Subject),
            body = NormalizeNullableText(input.Body),
            htmlBody = NormalizeNullableText(input.HtmlBody),
            replyAll = input.ReplyAll,
            contentHash = NormalizeOptional(input.ContentHash)?.ToLowerInvariant()
        };
        var json = JsonSerializer.Serialize(canonical, JsonDefaults.Options);
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(json))).ToLowerInvariant();
    }

    private static string? NormalizeNullableText(string? value) => value is null ? null :
        value.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');

    private static string? NormalizeOptional(string? value)
    {
        var normalized = value?.Trim();
        return string.IsNullOrEmpty(normalized) ? null : normalized;
    }
}
