using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;

namespace Mailflow.OutlookConnector;

public sealed class CoreConnectorClient : IDisposable
{
    private readonly ConnectorConfiguration _configuration;
    private readonly HttpClient _http;

    public CoreConnectorClient(ConnectorConfiguration configuration)
    {
        _configuration = configuration;
        _http = new HttpClient
        {
            BaseAddress = EnsureTrailingSlash(configuration.CoreBaseUrl),
            Timeout = TimeSpan.FromSeconds(configuration.HttpTimeoutSeconds)
        };
        _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", configuration.ConnectorToken);
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("mailflow-outlook-connector/0.1.0");
        _http.DefaultRequestHeaders.Add("X-Mailflow-Connector-Id", configuration.ConnectorId);
    }

    public async Task<IReadOnlyList<string>> PostEventsAsync(
        IReadOnlyList<ConnectorEventEnvelope> events,
        CancellationToken cancellationToken)
    {
        using var response = await _http.PostAsJsonAsync(
            $"v1/connector/{ConnectorIdPath}/events",
            new EventBatchRequest(_configuration.ConnectorId, events),
            JsonDefaults.Options,
            cancellationToken);
        await EnsureSuccessAsync(response, cancellationToken);

        if (response.StatusCode == HttpStatusCode.NoContent)
        {
            return events.Select(item => item.EventId).ToArray();
        }

        var json = await response.Content.ReadAsStringAsync(cancellationToken);
        if (string.IsNullOrWhiteSpace(json))
        {
            return events.Select(item => item.EventId).ToArray();
        }

        var body = JsonSerializer.Deserialize<EventBatchResponse>(json, JsonDefaults.Options);
        return body?.AcceptedEventIds ?? events.Select(item => item.EventId).ToArray();
    }

    public async Task<IReadOnlyList<LeasedCommand>> LeaseCommandsAsync(int maximumCommands, CancellationToken cancellationToken)
    {
        using var response = await _http.PostAsJsonAsync(
            $"v1/connector/{ConnectorIdPath}/commands/lease",
            new LeaseCommandsRequest(
                _configuration.ConnectorId,
                Math.Clamp(maximumCommands, 1, _configuration.CommandBatchSize),
                _configuration.CommandLeaseSeconds),
            JsonDefaults.Options,
            cancellationToken);

        if (response.StatusCode == HttpStatusCode.NoContent)
        {
            return [];
        }

        await EnsureSuccessAsync(response, cancellationToken);
        var json = await response.Content.ReadAsStringAsync(cancellationToken);
        if (string.IsNullOrWhiteSpace(json))
        {
            return [];
        }

        using var document = JsonDocument.Parse(json);
        if (document.RootElement.ValueKind == JsonValueKind.Array)
        {
            return document.RootElement.Deserialize<List<LeasedCommand>>(JsonDefaults.Options) ?? [];
        }

        return document.RootElement.Deserialize<LeaseCommandsResponse>(JsonDefaults.Options)?.Commands ?? [];
    }

    public async Task CompleteCommandAsync(CommandCompletionRequest completion, CancellationToken cancellationToken)
    {
        using var response = await _http.PostAsJsonAsync(
            $"v1/connector/{ConnectorIdPath}/commands/{Uri.EscapeDataString(completion.CommandId)}/complete",
            completion,
            JsonDefaults.Options,
            cancellationToken);
        await EnsureSuccessAsync(response, cancellationToken);
    }

    public async Task SendHeartbeatAsync(HeartbeatRequest heartbeat, CancellationToken cancellationToken)
    {
        using var response = await _http.PostAsJsonAsync(
            $"v1/connector/{ConnectorIdPath}/heartbeat",
            heartbeat,
            JsonDefaults.Options,
            cancellationToken);
        await EnsureSuccessAsync(response, cancellationToken);
    }

    private static async Task EnsureSuccessAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        if (response.IsSuccessStatusCode)
        {
            return;
        }

        var body = await response.Content.ReadAsStringAsync(cancellationToken);
        if (body.Length > 1_000)
        {
            body = body[..1_000];
        }

        throw new HttpRequestException(
            $"Core returned {(int)response.StatusCode} {response.ReasonPhrase}: {body}",
            null,
            response.StatusCode);
    }

    private static Uri EnsureTrailingSlash(Uri value) =>
        value.AbsoluteUri.EndsWith('/') ? value : new Uri(value.AbsoluteUri + "/");

    private string ConnectorIdPath => Uri.EscapeDataString(_configuration.ConnectorId);

    public void Dispose() => _http.Dispose();
}
