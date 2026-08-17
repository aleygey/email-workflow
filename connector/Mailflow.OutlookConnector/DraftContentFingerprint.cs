using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Mailflow.OutlookConnector;

public sealed record DraftAttachmentFingerprint(
    int Index,
    string Name,
    long Size,
    string? ContentId,
    string? MimeType);

public sealed record DraftFingerprintInput(
    string Subject,
    IReadOnlyList<string> To,
    IReadOnlyList<string> Cc,
    IReadOnlyList<string> Bcc,
    string BodyFormat,
    string Body,
    IReadOnlyList<DraftAttachmentFingerprint> Attachments);

/// <summary>
/// Builds the approval-bound fingerprint used by the Outlook connector. The
/// fingerprint intentionally covers every field that can materially change
/// who receives a draft or what they receive, while normalizing recipient
/// order and Outlook's line-ending conversions.
/// </summary>
public static class DraftContentFingerprint
{
    public const string Schema = "mailflow-draft-content-v2";

    public static string Compute(DraftFingerprintInput input)
    {
        var canonical = new
        {
            schema = Schema,
            subject = NormalizeText(input.Subject),
            to = NormalizeRecipients(input.To),
            cc = NormalizeRecipients(input.Cc),
            bcc = NormalizeRecipients(input.Bcc),
            bodyFormat = input.BodyFormat.Trim().ToLowerInvariant(),
            body = NormalizeText(input.Body),
            attachments = input.Attachments
                .OrderBy(item => item.Index)
                .Select(item => new
                {
                    index = item.Index,
                    name = NormalizeText(item.Name),
                    size = item.Size,
                    contentId = NormalizeOptional(item.ContentId),
                    mimeType = NormalizeOptional(item.MimeType)?.ToLowerInvariant()
                })
                .ToArray()
        };
        var json = JsonSerializer.Serialize(canonical, JsonDefaults.Options);
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(json))).ToLowerInvariant();
    }

    private static string[] NormalizeRecipients(IEnumerable<string> values) => values
        .Select(value => (value ?? "").Trim().ToLowerInvariant())
        .Where(value => value.Length > 0)
        .Distinct(StringComparer.Ordinal)
        .OrderBy(value => value, StringComparer.Ordinal)
        .ToArray();

    private static string NormalizeText(string? value) =>
        (value ?? "").Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');

    private static string? NormalizeOptional(string? value)
    {
        var normalized = value?.Trim();
        return string.IsNullOrEmpty(normalized) ? null : normalized;
    }
}
