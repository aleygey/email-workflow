using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Mailflow.OutlookConnector;

/// <summary>
/// Identifies the exact logical payload that produced a draft version. This is
/// separate from the resulting Outlook content fingerprint because Outlook may
/// normalize HTML and resolve recipient aliases while saving.
/// </summary>
public static class DraftUpdateRequestFingerprint
{
    public const string Schema = "mailflow-draft-update-v1";

    public static string Compute(UpdateDraftArguments input)
    {
        var canonical = new
        {
            schema = Schema,
            draftId = input.DraftId.Trim(),
            version = input.Version,
            runId = NormalizeOptional(input.RunId),
            subject = NormalizeNullableText(input.Subject),
            body = NormalizeNullableText(input.Body),
            htmlBody = NormalizeNullableText(input.HtmlBody),
            to = NormalizeNullableRecipients(input.To),
            cc = NormalizeNullableRecipients(input.Cc),
            bcc = NormalizeNullableRecipients(input.Bcc)
        };
        var json = JsonSerializer.Serialize(canonical, JsonDefaults.Options);
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(json))).ToLowerInvariant();
    }

    private static string? NormalizeNullableText(string? value) => value is null ? null : NormalizeText(value);

    private static string[]? NormalizeNullableRecipients(IEnumerable<string>? values) => values?
        .Select(value => (value ?? "").Trim().ToLowerInvariant())
        .OrderBy(value => value, StringComparer.Ordinal)
        .ToArray();

    private static string NormalizeText(string value) =>
        value.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');

    private static string? NormalizeOptional(string? value)
    {
        var normalized = value?.Trim();
        return string.IsNullOrEmpty(normalized) ? null : normalized;
    }
}
