import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { MailflowToolExecutor, type McpToolResult } from "./tools.js";

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpServerOptions {
  name?: string;
  version?: string;
}

const LATEST_PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([LATEST_PROTOCOL_VERSION, "2025-03-26", "2024-11-05"]);

export class MailflowMcpServer {
  private initialized = false;
  private readonly pending = new Map<JsonRpcId, AbortController>();
  private readonly name: string;
  private readonly version: string;

  constructor(
    private readonly tools: MailflowToolExecutor,
    options: McpServerOptions = {},
  ) {
    this.name = options.name ?? "mailflow-mcp";
    this.version = options.version ?? "0.1.0";
  }

  async handlePayload(payload: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | undefined> {
    if (Array.isArray(payload)) {
      if (payload.length === 0) return rpcError(null, -32600, "Invalid Request");
      const responses = (
        await Promise.all(payload.map((item) => this.handleMessage(item)))
      ).filter((item): item is JsonRpcResponse => item !== undefined);
      return responses.length > 0 ? responses : undefined;
    }
    return this.handleMessage(payload);
  }

  async handleMessage(payload: unknown): Promise<JsonRpcResponse | undefined> {
    if (!isRecord(payload) || payload.jsonrpc !== "2.0" || typeof payload.method !== "string") {
      const id = isRecord(payload) && isJsonRpcId(payload.id) ? payload.id : null;
      return rpcError(id, -32600, "Invalid Request");
    }
    const request = payload as unknown as JsonRpcRequest;
    const hasId = Object.prototype.hasOwnProperty.call(payload, "id");
    const id = hasId && isJsonRpcId(request.id) ? (request.id as JsonRpcId) : null;
    if (hasId && !isJsonRpcId(request.id)) return rpcError(null, -32600, "Invalid Request");

    if (request.method === "notifications/initialized") {
      this.initialized = true;
      return hasId ? rpcResult(id, {}) : undefined;
    }
    if (request.method === "notifications/cancelled") {
      this.cancelRequest(request.params);
      return hasId ? rpcResult(id, {}) : undefined;
    }
    if (!hasId) return undefined;

    switch (request.method) {
      case "initialize":
        return this.initialize(id, request.params);
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        if (!this.initialized) return rpcError(id, -32002, "Server not initialized");
        return rpcResult(id, { tools: this.tools.listTools() });
      case "tools/call":
        if (!this.initialized) return rpcError(id, -32002, "Server not initialized");
        return this.callTool(id, request.params);
      default:
        return rpcError(id, -32601, "Method not found");
    }
  }

  private initialize(id: JsonRpcId, params: unknown): JsonRpcResponse {
    if (!isRecord(params) || typeof params.protocolVersion !== "string") {
      return rpcError(id, -32602, "initialize requires protocolVersion");
    }
    const requested = params.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : LATEST_PROTOCOL_VERSION;
    this.initialized = true;
    return rpcResult(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: this.name, version: this.version },
      instructions:
        "Mail tools are policy constrained. mail_request_send only creates a human approval request and never sends directly.",
    });
  }

  private async callTool(id: JsonRpcId, params: unknown): Promise<JsonRpcResponse> {
    if (!isRecord(params) || typeof params.name !== "string") {
      return rpcError(id, -32602, "tools/call requires a tool name");
    }
    const controller = new AbortController();
    this.pending.set(id, controller);
    try {
      const result: McpToolResult = await this.tools.callTool(params.name, params.arguments, controller.signal);
      return rpcResult(id, result);
    } finally {
      this.pending.delete(id);
    }
  }

  private cancelRequest(params: unknown): void {
    if (!isRecord(params) || !isJsonRpcId(params.requestId)) return;
    this.pending.get(params.requestId)?.abort(new Error("Cancelled by MCP client"));
  }
}

export interface StdioServerOptions {
  input?: Readable;
  output?: Writable;
  errorOutput?: Writable;
  maxInputBytes?: number;
}

/** Run newline-delimited MCP JSON-RPC over stdio. stdout is protocol-only. */
export async function runStdioServer(server: MailflowMcpServer, options: StdioServerOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const maxInputBytes = Math.max(1_024, Math.min(options.maxInputBytes ?? 4 * 1024 * 1024, 32 * 1024 * 1024));
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY, terminal: false });
  const active = new Set<Promise<void>>();

  lines.on("line", (line) => {
    if (line.trim().length === 0) return;
    const operation = processLine(server, line, output, maxInputBytes).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      errorOutput.write(`[mailflow-mcp] stdio write failure: ${message}\n`);
    });
    active.add(operation);
    void operation.finally(() => active.delete(operation));
  });

  await new Promise<void>((resolve, reject) => {
    lines.once("close", resolve);
    lines.once("error", reject);
  });
  await Promise.allSettled(active);
}

async function processLine(
  server: MailflowMcpServer,
  line: string,
  output: Writable,
  maxInputBytes: number,
): Promise<void> {
  if (Buffer.byteLength(line, "utf8") > maxInputBytes) {
    await writeJson(output, rpcError(null, -32600, "Request exceeds the MCP input safety limit"));
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(line) as unknown;
  } catch {
    await writeJson(output, rpcError(null, -32700, "Parse error"));
    return;
  }
  const response = await server.handlePayload(payload);
  if (response !== undefined) await writeJson(output, response);
}

async function writeJson(output: Writable, value: unknown): Promise<void> {
  const data = `${JSON.stringify(value)}\n`;
  if (output.write(data)) return;
  await new Promise<void>((resolve, reject) => {
    output.once("drain", resolve);
    output.once("error", reject);
  });
}

function rpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}
