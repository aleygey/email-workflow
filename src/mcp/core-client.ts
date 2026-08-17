/**
 * The only place where MCP tool calls are translated into Mailflow Core HTTP
 * requests. Keep route changes here so the JSON-RPC and tool layers do not
 * become coupled to the Core implementation.
 */

export interface CoreClientOptions {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
  allowInsecureRemote?: boolean;
  fetchImpl?: typeof fetch;
  maxResponseBytes?: number;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export class CoreClientError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    code: string,
    message: string,
    options: { status?: number; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CoreClientError";
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}

export const CORE_ROUTES = {
  mails: "/v1/mails",
  mail: (mailId: string) => `/v1/mails/${encodePathId(mailId, "mailId")}`,
  attachments: (mailId: string) => `/v1/mails/${encodePathId(mailId, "mailId")}/attachments`,
  exportAttachment: (mailId: string, attachmentId: string) =>
    `/v1/mails/${encodePathId(mailId, "mailId")}/attachments/${encodePathId(attachmentId, "attachmentId")}/export`,
  replyDrafts: (mailId: string) => `/v1/mails/${encodePathId(mailId, "mailId")}/reply-drafts`,
  run: (runId: string) => `/v1/runs/${encodePathId(runId, "runId")}`,
  requestSend: (draftId: string) => `/v1/drafts/${encodePathId(draftId, "draftId")}/request-send`,
  legacyImports: "/v1/legacy/imports",
} as const;

export class MailflowCoreClient {
  readonly baseUrl: URL;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;

  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CoreClientOptions) {
    this.baseUrl = validateBaseUrl(options.baseUrl, options.allowInsecureRemote ?? false);
    this.timeoutMs = boundedInteger(options.timeoutMs, 15_000, 100, 120_000);
    this.maxResponseBytes = boundedInteger(options.maxResponseBytes, 4 * 1024 * 1024, 1_024, 32 * 1024 * 1024);
    this.token = normalizeToken(options.token);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async searchMails(input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const query: RequestOptions["query"] = {};
    copyQueryString(input, query, "query");
    copyQueryString(input, query, "folder");
    copyQueryString(input, query, "fromContains");
    copyQueryString(input, query, "subjectContains");
    copyQueryBoolean(input, query, "unreadOnly");
    if (input.limit !== undefined) query.limit = boundedInteger(input.limit, 20, 1, 100);
    return this.request("GET", CORE_ROUTES.mails, { query, signal });
  }

  async getMail(mailId: string, input: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    return this.request("GET", CORE_ROUTES.mail(mailId), {
      query: { thread: optionalBoolean(input.thread) },
      signal,
    });
  }

  async listAttachments(mailId: string, signal?: AbortSignal): Promise<unknown> {
    return this.request("GET", CORE_ROUTES.attachments(mailId), { signal });
  }

  async exportAttachment(
    mailId: string,
    attachmentId: string,
    input: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    const body: Record<string, unknown> = {};
    if (typeof input.purpose === "string") body.purpose = input.purpose;
    if (typeof input.workspace === "string") body.workspace = input.workspace;
    return this.request("POST", CORE_ROUTES.exportAttachment(mailId, attachmentId), { body, signal });
  }

  async createReplyDraft(mailId: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.request("POST", CORE_ROUTES.replyDrafts(mailId), {
      body: {
        body: requiredString(input.body, "body", 1_000_000),
        replyMode: optionalEnum(input.replyMode, ["reply", "replyAll"] as const) ?? "reply",
        subject: optionalString(input.subject, "subject", 998),
        runId: optionalString(input.runId, "runId", 512),
      },
      signal,
    });
  }

  async getRun(runId: string, signal?: AbortSignal): Promise<unknown> {
    return this.request("GET", CORE_ROUTES.run(runId), { signal });
  }

  async requestSend(draftId: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.request("POST", CORE_ROUTES.requestSend(draftId), {
      body: {
        reason: optionalString(input.reason, "reason", 4_000),
        expectedVersion:
          input.expectedVersion === undefined
            ? undefined
            : boundedInteger(input.expectedVersion, 1, 1, Number.MAX_SAFE_INTEGER),
      },
      signal,
    });
  }

  async importLegacy(bundle: unknown, sourceHash: string, signal?: AbortSignal): Promise<unknown> {
    return this.request("POST", CORE_ROUTES.legacyImports, {
      body: bundle,
      headers: { "idempotency-key": `legacy-win-console:${sourceHash}` },
      signal,
    });
  }

  /**
   * Public for the WinConsole compatibility client. Product code should use
   * the typed methods above instead of scattering route strings.
   */
  async request(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options: RequestOptions = {},
  ): Promise<unknown> {
    if (!path.startsWith("/") || path.startsWith("//")) {
      throw new CoreClientError("INVALID_ROUTE", "Core route must be an absolute path");
    }
    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("Mailflow Core request timed out"));
    }, this.timeoutMs);
    const abortFromCaller = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abortFromCaller, { once: true });

    const headers = new Headers({
      accept: "application/json",
      "user-agent": "mailflow-mcp/1",
      ...options.headers,
    });
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    let body: string | undefined;
    if (options.body !== undefined) {
      headers.set("content-type", "application/json; charset=utf-8");
      body = JSON.stringify(options.body);
    }

    try {
      const response = await this.fetchImpl(url, {
        method,
        headers,
        body,
        signal: controller.signal,
        redirect: "error",
      });
      const responseText = await readResponseText(response, this.maxResponseBytes);
      if (!response.ok) throw httpError(response.status, responseText);
      if (response.status === 204 || responseText.length === 0) return {};
      try {
        return JSON.parse(responseText) as unknown;
      } catch (error) {
        throw new CoreClientError("CORE_INVALID_RESPONSE", "Mailflow Core returned invalid JSON", {
          status: response.status,
          cause: error,
        });
      }
    } catch (error) {
      if (error instanceof CoreClientError) throw error;
      if (timedOut) {
        throw new CoreClientError("CORE_TIMEOUT", `Mailflow Core did not respond within ${this.timeoutMs} ms`, {
          retryable: true,
          cause: error,
        });
      }
      if (options.signal?.aborted) {
        throw new CoreClientError("REQUEST_CANCELLED", "Mailflow Core request was cancelled", { cause: error });
      }
      throw new CoreClientError("CORE_UNAVAILABLE", "Mailflow Core is unavailable", {
        retryable: true,
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abortFromCaller);
    }
  }
}

function validateBaseUrl(value: string, allowInsecureRemote: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (error) {
    throw new CoreClientError("INVALID_BASE_URL", "MAILFLOW_BASE_URL is not a valid URL", { cause: error });
  }
  if (parsed.username || parsed.password) {
    throw new CoreClientError("INVALID_BASE_URL", "Credentials must not be embedded in MAILFLOW_BASE_URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CoreClientError("INVALID_BASE_URL", "Mailflow Core URL must use http or https");
  }
  if (parsed.protocol === "http:" && !isLoopback(parsed.hostname) && !allowInsecureRemote) {
    throw new CoreClientError(
      "INSECURE_BASE_URL",
      "Plain HTTP is only allowed for loopback addresses; use HTTPS or explicitly allow a trusted host-only network",
    );
  }
  parsed.pathname = parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`;
  parsed.search = "";
  parsed.hash = "";
  return parsed;
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");
}

function normalizeToken(token: string | undefined): string | undefined {
  const value = token?.trim();
  if (!value) return undefined;
  if (/\r|\n/u.test(value)) throw new CoreClientError("INVALID_TOKEN", "Core API token contains invalid characters");
  return value;
}

function encodePathId(value: string, name: string): string {
  return encodeURIComponent(requiredString(value, name, 512));
}

function requiredString(value: unknown, name: string, maxLength = 512): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CoreClientError("INVALID_ARGUMENT", `${name} must be a non-empty string`);
  }
  if (value.length > maxLength || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new CoreClientError("INVALID_ARGUMENT", `${name} is invalid or too long`);
  }
  return value;
}

function optionalString(value: unknown, name: string, maxLength: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return requiredString(value, name, maxLength);
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new CoreClientError("INVALID_ARGUMENT", "Expected a boolean value");
  return value;
}

function optionalEnum<T extends readonly string[]>(value: unknown, values: T): T[number] | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !values.includes(value)) {
    throw new CoreClientError("INVALID_ARGUMENT", `Expected one of: ${values.join(", ")}`);
  }
  return value as T[number];
}

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.trunc(parsed)));
}

function copyQueryString(
  input: Record<string, unknown>,
  query: Record<string, string | number | boolean | undefined>,
  key: string,
): void {
  const value = input[key];
  if (value === undefined) return;
  query[key] = requiredString(value, key, 2_000);
}

function copyQueryBoolean(
  input: Record<string, unknown>,
  query: Record<string, string | number | boolean | undefined>,
  key: string,
): void {
  const value = input[key];
  if (value === undefined) return;
  query[key] = optionalBoolean(value);
}

async function readResponseText(response: Response, maximumBytes: number): Promise<string> {
  const declared = Number.parseInt(response.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > maximumBytes) {
    throw new CoreClientError("CORE_RESPONSE_TOO_LARGE", "Mailflow Core response exceeded the safety limit", {
      status: response.status,
    });
  }
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength > maximumBytes) {
    throw new CoreClientError("CORE_RESPONSE_TOO_LARGE", "Mailflow Core response exceeded the safety limit", {
      status: response.status,
    });
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(buffer);
}

function httpError(status: number, responseText: string): CoreClientError {
  if (status === 401 || status === 403) {
    return new CoreClientError("CORE_AUTH_ERROR", "Mailflow Core rejected the API token", { status });
  }
  if (status === 404) {
    return new CoreClientError("CORE_NOT_FOUND", "The requested Mailflow resource was not found", { status });
  }
  if (status === 409) {
    return new CoreClientError("CORE_CONFLICT", safeErrorMessage(responseText, "Mailflow Core reported a conflict"), {
      status,
    });
  }
  if (status === 429) {
    return new CoreClientError("CORE_RATE_LIMITED", "Mailflow Core rate limit was reached", {
      status,
      retryable: true,
    });
  }
  return new CoreClientError(
    "CORE_HTTP_ERROR",
    safeErrorMessage(responseText, `Mailflow Core request failed with HTTP ${status}`),
    { status, retryable: status >= 500 },
  );
}

function safeErrorMessage(text: string, fallback: string): string {
  try {
    const value = JSON.parse(text) as unknown;
    if (isRecord(value)) {
      const candidate = value.message ?? value.error;
      if (typeof candidate === "string" && candidate.length > 0 && candidate.length <= 500) {
        return candidate.replace(/[\r\n]+/gu, " ");
      }
    }
  } catch {
    // Deliberately do not reflect arbitrary HTML/text responses to the agent.
  }
  return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
