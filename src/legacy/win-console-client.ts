import { randomUUID } from "node:crypto";
import { CoreClientError, MailflowCoreClient, type CoreClientOptions } from "../mcp/core-client.js";

export interface WinConsoleCapabilityManifest {
  id: string;
  title: string;
  apiBaseUrl: string;
  panel: { url: string };
  tools: string[];
  events: string[];
  [key: string]: unknown;
}

export interface WinConsoleCapabilityClientOptions extends CoreClientOptions {
  registrationPath?: string;
  heartbeatPath?: string;
  instanceId?: string;
  heartbeatIntervalMs?: number;
}

export interface CapabilityLease {
  capabilityId: string;
  registrationId: string;
  heartbeatPath: string;
  leaseToken?: string;
  leaseSeconds?: number;
  response: unknown;
}

export interface HeartbeatRunOptions {
  signal?: AbortSignal;
  onError?: (error: CoreClientError) => void;
  onHeartbeat?: (response: unknown) => void;
}

export class WinConsoleCapabilityClient {
  readonly instanceId: string;
  private readonly client: MailflowCoreClient;
  private readonly registrationPath: string;
  private readonly heartbeatPathTemplate: string;
  private readonly heartbeatIntervalMs?: number;

  constructor(options: WinConsoleCapabilityClientOptions) {
    this.client = new MailflowCoreClient(options);
    this.registrationPath = validateRoute(options.registrationPath ?? "/api/external-capabilities/register");
    this.heartbeatPathTemplate = validateRoute(
      options.heartbeatPath ?? "/api/external-capabilities/{id}/heartbeat",
      true,
    );
    this.instanceId = options.instanceId ?? `mailflow_${randomUUID().replaceAll("-", "")}`;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs;
  }

  async register(manifest: WinConsoleCapabilityManifest, signal?: AbortSignal): Promise<CapabilityLease> {
    validateManifest(manifest);
    const response = await this.client.request("POST", this.registrationPath, {
      body: { ...manifest, instanceId: this.instanceId },
      signal,
    });
    const value = isRecord(response) ? response : {};
    const registrationId = firstString(value, ["registrationId", "leaseId", "id"]) ?? manifest.id;
    const responseHeartbeat = firstString(value, ["heartbeatPath", "heartbeatUrl"]);
    const heartbeatPath = responseHeartbeat
      ? normalizeServerHeartbeatPath(responseHeartbeat, this.client.baseUrl)
      : this.heartbeatPathTemplate.replace("{id}", encodeURIComponent(registrationId));
    return {
      capabilityId: manifest.id,
      registrationId,
      heartbeatPath,
      leaseToken: firstString(value, ["leaseToken", "heartbeatToken"]),
      leaseSeconds: firstNumber(value, ["leaseSeconds", "ttlSeconds"]),
      response,
    };
  }

  async heartbeat(lease: CapabilityLease, signal?: AbortSignal): Promise<unknown> {
    return this.client.request("POST", validateRoute(lease.heartbeatPath), {
      body: {
        id: lease.capabilityId,
        registrationId: lease.registrationId,
        instanceId: this.instanceId,
        status: "ready",
        at: new Date().toISOString(),
        ...(lease.leaseToken ? { leaseToken: lease.leaseToken } : {}),
      },
      signal,
    });
  }

  /** Register once, then maintain the lease until the signal aborts. */
  async registerAndHeartbeat(
    manifest: WinConsoleCapabilityManifest,
    options: HeartbeatRunOptions = {},
  ): Promise<CapabilityLease> {
    const lease = await this.register(manifest, options.signal);
    const configured = this.heartbeatIntervalMs;
    const leaseDerived = lease.leaseSeconds ? Math.max(1_000, Math.floor((lease.leaseSeconds * 1_000) / 2)) : undefined;
    const intervalMs = boundedInterval(configured ?? leaseDerived ?? 15_000);
    while (!options.signal?.aborted) {
      await abortableDelay(intervalMs, options.signal);
      if (options.signal?.aborted) break;
      try {
        const response = await this.heartbeat(lease, options.signal);
        options.onHeartbeat?.(response);
      } catch (error) {
        if (options.signal?.aborted) break;
        const safeError =
          error instanceof CoreClientError
            ? error
            : new CoreClientError("WINCONSOLE_HEARTBEAT_FAILED", "WinConsole heartbeat failed", {
                retryable: true,
                cause: error,
              });
        options.onError?.(safeError);
      }
    }
    return lease;
  }
}

export function createMailflowCapabilityManifest(
  apiBaseUrl: string,
  options: { id?: string; title?: string; panelPath?: string } = {},
): WinConsoleCapabilityManifest {
  const base = new URL(apiBaseUrl);
  const panelPath = options.panelPath ?? "/winconsole-panel";
  return {
    id: options.id ?? "mailflow-v2",
    title: options.title ?? "邮件工作流 v2",
    apiBaseUrl: base.toString().replace(/\/$/u, ""),
    panel: { url: new URL(panelPath, base).toString() },
    tools: ["outlook_search", "outlook_read", "outlook_attachments"],
    events: ["mailflow:queued", "mailflow:session", "mailflow:sent"],
  };
}

function validateManifest(manifest: WinConsoleCapabilityManifest): void {
  if (!manifest.id || !/^[a-zA-Z0-9._-]{1,128}$/u.test(manifest.id)) {
    throw new CoreClientError("INVALID_CAPABILITY", "Capability id is invalid");
  }
  for (const field of [manifest.title, manifest.apiBaseUrl, manifest.panel?.url]) {
    if (typeof field !== "string" || field.length === 0) {
      throw new CoreClientError("INVALID_CAPABILITY", "Capability manifest is incomplete");
    }
  }
}

function normalizeServerHeartbeatPath(value: string, base: URL): string {
  const parsed = new URL(value, base);
  if (parsed.origin !== base.origin) {
    throw new CoreClientError("INVALID_HEARTBEAT_URL", "WinConsole returned a cross-origin heartbeat URL");
  }
  return validateRoute(`${parsed.pathname}${parsed.search}`);
}

function validateRoute(path: string, allowTemplate = false): string {
  if (!path.startsWith("/") || path.startsWith("//") || /[\r\n]/u.test(path)) {
    throw new CoreClientError("INVALID_ROUTE", "WinConsole route is invalid");
  }
  if (!allowTemplate && path.includes("{")) {
    throw new CoreClientError("INVALID_ROUTE", "Unresolved WinConsole route template");
  }
  return path;
}

function boundedInterval(value: number): number {
  if (!Number.isFinite(value)) return 15_000;
  return Math.max(500, Math.min(5 * 60_000, Math.trunc(value)));
}

async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(finish, ms);
    const aborted = () => finish();
    signal?.addEventListener("abort", aborted, { once: true });
    function finish(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      resolve();
    }
  });
}

function firstString(value: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) if (typeof value[key] === "string" && value[key]) return value[key] as string;
  return undefined;
}

function firstNumber(value: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) if (typeof value[key] === "number" && Number.isFinite(value[key])) return value[key] as number;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
