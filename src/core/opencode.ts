import type {
  OpenCodeAdapterLike,
  OpenCodeHealth,
  OpenCodeMessage,
  OpenCodeSessionStatus,
} from "./types.js";
import { asString, isRecord } from "./util.js";

export interface OpenCodeAdapterOptions {
  baseUrl: string;
  username?: string;
  password?: string;
  defaultAgent?: string;
  requireSafeAgent?: boolean;
  allowInsecureRemote?: boolean;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class OpenCodeHttpError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "OpenCodeHttpError";
    this.status = status;
    this.body = body;
  }
}

export class OpenCodeHttpAdapter implements OpenCodeAdapterLike {
  readonly baseUrl: URL;
  readonly timeoutMs: number;
  readonly fetchImplementation: typeof fetch;
  readonly authorization?: string;
  readonly defaultAgent: string;
  readonly requireSafeAgent: boolean;

  constructor(options: OpenCodeAdapterOptions) {
    this.baseUrl = new URL(options.baseUrl.endsWith("/") ? options.baseUrl : `${options.baseUrl}/`);
    if (this.baseUrl.protocol !== "https:" && !(this.baseUrl.protocol === "http:" && isLoopbackHost(this.baseUrl.hostname))) {
      if (!options.allowInsecureRemote) {
        throw new Error("OpenCode must use loopback HTTP or HTTPS; refusing to send mail or credentials over remote plaintext HTTP");
      }
    }
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImplementation = options.fetch ?? globalThis.fetch;
    this.defaultAgent = options.defaultAgent?.trim() || "mailflow-email";
    this.requireSafeAgent = options.requireSafeAgent !== false;
    if (options.username !== undefined || options.password !== undefined) {
      this.authorization = `Basic ${Buffer.from(`${options.username ?? "opencode"}:${options.password ?? ""}`).toString("base64")}`;
    }
  }

  async health(signal?: AbortSignal): Promise<OpenCodeHealth> {
    try {
      const body = await this.request("global/health", { method: "GET", signal });
      return { ok: extractHealth(body), version: extractString(body, ["version"]), details: body };
    } catch (error) {
      if (!(error instanceof OpenCodeHttpError) || error.status !== 404) throw error;
      const body = await this.request("health", { method: "GET", signal });
      return { ok: extractHealth(body), version: extractString(body, ["version"]), details: body };
    }
  }

  async createSession(input: { directory: string; title: string; signal?: AbortSignal }): Promise<{ sessionId: string }> {
    const query = input.directory ? `?directory=${encodeURIComponent(input.directory)}` : "";
    const body = await this.request(`session${query}`, {
      method: "POST",
      body: { title: input.title },
      signal: input.signal,
    });
    const sessionId = extractString(body, ["id", "sessionId", "session_id"]);
    if (!sessionId) throw new Error("OpenCode session.create response did not contain a session id");
    return { sessionId };
  }

  async promptAsync(input: {
    sessionId: string;
    text: string;
    directory?: string;
    model?: string | { providerID?: string; modelID?: string };
    agent?: string;
    permissionProfile?: string;
    signal?: AbortSignal;
  }): Promise<{ accepted: boolean; messageId?: string }> {
    const agent = input.agent?.trim() || this.defaultAgent;
    if (input.permissionProfile && !["mail-untrusted", "mail-approval-required"].includes(input.permissionProfile)) {
      throw new Error(`Unsupported OpenCode permission profile: ${input.permissionProfile}`);
    }
    if (this.requireSafeAgent) await this.assertSafeAgent(agent, input.directory, input.signal);
    const payload: Record<string, unknown> = {
      agent,
      parts: [{ type: "text", text: input.text }],
      // Defense in depth for current OpenCode releases. The named agent policy below
      // remains the authority because message-level tool maps cannot cover unknown tools.
      tools: {
        bash: false,
        edit: false,
        write: false,
        patch: false,
        apply_patch: false,
        task: false,
        webfetch: false,
        websearch: false,
        skill: false,
      },
    };
    if (input.model) payload.model = normalizeModel(input.model);
    const body = await this.request(`session/${encodeURIComponent(input.sessionId)}/prompt_async`, {
      method: "POST",
      body: payload,
      signal: input.signal,
      allowEmpty: true,
    });
    const messageId = extractString(body, ["id", "messageId", "message_id"]);
    return { accepted: true, messageId: messageId || undefined };
  }

  private async assertSafeAgent(agentName: string, directory?: string, signal?: AbortSignal): Promise<void> {
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : "";
    const body = await this.request(`agent${query}`, { method: "GET", signal });
    if (!Array.isArray(body)) throw new Error("OpenCode /agent response was not an array; refusing an unverified agent");
    const agent = body.find((item) => isRecord(item) && (item.name === agentName || item.id === agentName));
    if (!isRecord(agent)) {
      throw new Error(`Required safe OpenCode agent \"${agentName}\" was not found; refusing fallback to the default build agent`);
    }
    if (agent.mode === "subagent" || agent.hidden === true) {
      throw new Error(`OpenCode agent \"${agentName}\" must be a visible primary/all agent`);
    }
    const rules = Array.isArray(agent.permission)
      ? agent.permission
      : Array.isArray(agent.permissions)
        ? agent.permissions
        : undefined;
    if (!rules || !hasFailClosedPermissionTail(rules)) {
      throw new Error(
        `OpenCode agent \"${agentName}\" is not fail-closed; configure a catch-all '*: deny' boundary followed only by the documented read-only and Mailflow MCP allowlist`,
      );
    }
  }

  async getStatus(sessionId: string, signal?: AbortSignal): Promise<OpenCodeSessionStatus> {
    try {
      const body = await this.request("session/status", { method: "GET", signal });
      if (isRecord(body) && !(sessionId in body) && !("type" in body) && !("status" in body) && !("state" in body)) {
        return { state: "idle", raw: body };
      }
      const selected = isRecord(body) && sessionId in body ? body[sessionId] : body;
      return normalizeStatus(selected);
    } catch (error) {
      if (!(error instanceof OpenCodeHttpError) || error.status !== 404) throw error;
      const body = await this.request(`session/${encodeURIComponent(sessionId)}`, { method: "GET", signal });
      return normalizeStatus(body);
    }
  }

  async getMessages(sessionId: string, signal?: AbortSignal): Promise<OpenCodeMessage[]> {
    const body = await this.request(`session/${encodeURIComponent(sessionId)}/message`, { method: "GET", signal });
    if (!Array.isArray(body)) return [];
    return body.map((item) => normalizeMessage(item)).filter((item): item is OpenCodeMessage => item !== undefined);
  }

  async abort(sessionId: string, signal?: AbortSignal): Promise<void> {
    await this.request(`session/${encodeURIComponent(sessionId)}/abort`, {
      method: "POST",
      signal,
      allowEmpty: true,
    });
  }

  private async request(
    path: string,
    options: {
      method: "GET" | "POST";
      body?: unknown;
      signal?: AbortSignal;
      allowEmpty?: boolean;
    },
  ): Promise<unknown> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    const headers = new Headers({ accept: "application/json" });
    if (this.authorization) headers.set("authorization", this.authorization);
    if (options.body !== undefined) headers.set("content-type", "application/json");
    const response = await this.fetchImplementation(new URL(path, this.baseUrl), {
      method: options.method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal,
    });
    const raw = await response.text();
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    if (!response.ok) {
      throw new OpenCodeHttpError(`OpenCode ${options.method} ${path} failed with HTTP ${response.status}`, response.status, body);
    }
    if (!raw && !options.allowEmpty) return {};
    return body;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/gu, "").toLocaleLowerCase();
  return normalized === "localhost" || normalized === "::1" || normalized.startsWith("127.");
}

function hasFailClosedPermissionTail(rawRules: unknown[]): boolean {
  const rules = rawRules.map(normalizePermissionRule).filter((rule): rule is PermissionRule => rule !== undefined);
  let boundary = -1;
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]!;
    if (rule.permission === "*" && rule.pattern === "*" && rule.action === "deny") boundary = index;
  }
  if (boundary < 0) return false;
  const readOnlyPermissions = new Set(["read", "glob", "grep", "list"]);
  const readOnlyMailflowTools = new Set([
    "mailflow_mail_search",
    "mailflow_mail_get",
    "mailflow_mail_list_attachments",
    "mailflow_mail_get_run",
    "mailflow_outlook_search",
    "mailflow_outlook_read",
  ]);
  if (!rules.slice(boundary + 1).every((rule) =>
    rule.action === "deny"
    || readOnlyPermissions.has(rule.permission)
    || (rule.action === "allow" && readOnlyMailflowTools.has(rule.permission)))) {
    return false;
  }
  return [
    ".env",
    ".env.local",
    ".env.production",
    "packages/app/.env",
    "packages/app/.env.local",
    "secrets/.env.production",
  ].every(
    (path) => effectivePermission(rules, "read", path) === "deny",
  );
}

function effectivePermission(rules: PermissionRule[], permission: string, resource: string): PermissionRule["action"] | undefined {
  let selected: PermissionRule["action"] | undefined;
  for (const rule of rules) {
    if (wildcardMatch(rule.permission, permission) && wildcardMatch(rule.pattern, resource)) selected = rule.action;
  }
  return selected;
}

function wildcardMatch(pattern: string, value: string): boolean {
  const expression = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*").replaceAll("?", ".");
  return new RegExp(`^${expression}$`, "u").test(value);
}

interface PermissionRule {
  permission: string;
  pattern: string;
  action: "allow" | "ask" | "deny";
}

function normalizePermissionRule(value: unknown): PermissionRule | undefined {
  if (!isRecord(value)) return undefined;
  // OpenCode v1 exposes { permission, pattern, action }; v2 uses
  // { action, resource, effect }. Support both while validating fail-closed.
  if (typeof value.permission === "string" && typeof value.action === "string") {
    if (!["allow", "ask", "deny"].includes(value.action)) return undefined;
    return {
      permission: value.permission,
      pattern: typeof value.pattern === "string" ? value.pattern : "*",
      action: value.action as PermissionRule["action"],
    };
  }
  if (typeof value.action === "string" && typeof value.effect === "string") {
    if (!["allow", "ask", "deny"].includes(value.effect)) return undefined;
    return {
      permission: value.action,
      pattern: typeof value.resource === "string" ? value.resource : "*",
      action: value.effect as PermissionRule["action"],
    };
  }
  return undefined;
}

function extractHealth(value: unknown): boolean {
  if (isRecord(value)) {
    if (typeof value.healthy === "boolean") return value.healthy;
    if (typeof value.ok === "boolean") return value.ok;
    if (asString(value.status).toLocaleLowerCase() === "ok") return true;
  }
  return true;
}

function extractString(value: unknown, keys: string[]): string {
  if (!isRecord(value)) return "";
  for (const key of keys) {
    const direct = asString(value[key]);
    if (direct) return direct;
  }
  if (isRecord(value.data)) return extractString(value.data, keys);
  if (isRecord(value.info)) return extractString(value.info, keys);
  return "";
}

function normalizeModel(model: string | { providerID?: string; modelID?: string }): unknown {
  if (typeof model !== "string") return model;
  const separator = model.indexOf("/");
  if (separator === -1) return model;
  return { providerID: model.slice(0, separator), modelID: model.slice(separator + 1) };
}

function normalizeStatus(value: unknown): OpenCodeSessionStatus {
  const type = isRecord(value) ? asString(value.type) || asString(value.status) || asString(value.state) : asString(value);
  const normalized = type.toLocaleLowerCase();
  if (["idle", "completed", "complete", "done", "success", "succeeded"].includes(normalized)) {
    return { state: "idle", raw: value };
  }
  if (["busy", "running", "working", "in_progress"].includes(normalized)) return { state: "busy", raw: value };
  if (["waiting", "permission", "question", "blocked"].includes(normalized)) return { state: "waiting", raw: value };
  if (["failed", "error", "cancelled", "aborted"].includes(normalized)) {
    return { state: "failed", raw: value, error: isRecord(value) ? asString(value.error) : undefined };
  }
  return { state: "unknown", raw: value };
}

function normalizeMessage(value: unknown): OpenCodeMessage | undefined {
  if (!isRecord(value)) return undefined;
  const info = isRecord(value.info) ? value.info : value;
  const parts = Array.isArray(value.parts) ? value.parts : [];
  const text = parts
    .filter(isRecord)
    .filter((part) => part.type === "text")
    .map((part) => asString(part.text))
    .filter(Boolean)
    .join("\n");
  const directText = asString(value.text)
    || asString(info.text)
    || asString(value.content)
    || asString(info.content);
  return {
    id: asString(info.id) || undefined,
    role: asString(info.role) || undefined,
    text: text || directText,
    raw: value,
  };
}
