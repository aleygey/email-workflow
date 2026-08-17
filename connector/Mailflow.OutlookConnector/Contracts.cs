using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Mailflow.OutlookConnector;

public sealed record OutlookLocator(string EntryId, string? StoreId = null, string? FolderPath = null);

public sealed record AttachmentSummary(int Index, string Name, long Size, string? ContentId, string? MimeType);

public sealed record MailSnapshot(
    OutlookLocator Locator,
    string? InternetMessageId,
    string? ConversationId,
    string Subject,
    string SenderName,
    string SenderAddress,
    IReadOnlyList<string> To,
    IReadOnlyList<string> Cc,
    DateTimeOffset ReceivedAt,
    DateTimeOffset? SentAt,
    bool Unread,
    string FolderPath,
    string? Body,
    string? HtmlBody,
    IReadOnlyList<AttachmentSummary> Attachments);

public sealed record ConnectorCheckpointHint(string Scope, DateTimeOffset ReceivedAt);

public sealed record ConnectorEventEnvelope(
    string EventId,
    string ConnectorId,
    string Type,
    DateTimeOffset OccurredAt,
    string Source,
    MailSnapshot Mail,
    ConnectorCheckpointHint Checkpoint)
{
    public static string StableEventId(string connectorId, MailSnapshot mail)
    {
        var identity = !string.IsNullOrWhiteSpace(mail.InternetMessageId)
            ? $"internet:{mail.InternetMessageId.Trim().ToLowerInvariant()}"
            : $"entry:{mail.Locator.StoreId}:{mail.Locator.EntryId}";
        var digest = SHA256.HashData(Encoding.UTF8.GetBytes($"{connectorId}:{identity}"));
        return $"evt_{Convert.ToHexString(digest).ToLowerInvariant()}";
    }
}

public sealed record EventBatchRequest(string ConnectorId, IReadOnlyList<ConnectorEventEnvelope> Events);

public sealed record EventBatchResponse(IReadOnlyList<string>? AcceptedEventIds);

public sealed record LeaseCommandsRequest(string ConnectorId, int MaxCommands, int LeaseSeconds);

public sealed class LeasedCommand
{
    public required string CommandId { get; init; }
    public required string Type { get; init; }
    public JsonElement Arguments { get; init; }
    public DateTimeOffset? LeaseExpiresAt { get; init; }
}

public sealed record LeaseCommandsResponse(IReadOnlyList<LeasedCommand>? Commands);

public sealed record CommandCompletionRequest(
    string ConnectorId,
    string CommandId,
    string Status,
    object? Result,
    ConnectorCommandError? Error,
    DateTimeOffset CompletedAt);

public sealed record ConnectorCommandError(string Code, string Message, bool Retryable);

public sealed record HeartbeatRequest(
    string ConnectorId,
    string Status,
    string Version,
    string MachineName,
    string UserName,
    int PendingEvents,
    DateTimeOffset StartedAt,
    DateTimeOffset SentAt,
    string? OutlookVersion);

public sealed record CommandExecutionResult(string Status, object? Result, ConnectorCommandError? Error)
{
    public static CommandExecutionResult Success(object? result) => new("succeeded", result, null);
    public static CommandExecutionResult Failure(string code, string message, bool retryable = false) =>
        new("failed", null, new ConnectorCommandError(code, message, retryable));
}

public static class JsonElementExtensions
{
    public static T DeserializeRequired<T>(this JsonElement element)
    {
        if (element.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null)
        {
            throw new ConnectorCommandException("invalid_arguments", "Command arguments are required.");
        }

        try
        {
            return element.Deserialize<T>(JsonDefaults.Options)
                ?? throw new ConnectorCommandException("invalid_arguments", "Command arguments could not be parsed.");
        }
        catch (JsonException exception)
        {
            throw new ConnectorCommandException("invalid_arguments", exception.Message, false, exception);
        }
    }
}

public sealed class ConnectorCommandException : Exception
{
    public ConnectorCommandException(string code, string message, bool retryable = false, Exception? inner = null)
        : base(message, inner)
    {
        Code = code;
        Retryable = retryable;
    }

    public string Code { get; }
    public bool Retryable { get; }
}
