#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadDotEnv, resolveMailflowConfig, type ResolveConfigOptions } from "./config.js";
import { createMailflowCapabilityManifest, WinConsoleCapabilityClient } from "./legacy/index.js";
import { createMailflowServer } from "./server/index.js";

const VERSION = "0.1.0";

interface ParsedArgs extends ResolveConfigOptions {
  command: "serve" | "doctor" | "init" | "help" | "version";
  output?: string;
  force?: boolean;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  if (args.command === "help") {
    printHelp();
    return;
  }
  if (args.command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (args.command === "init") {
    await initializeEnvironment(args.output, args.force);
    return;
  }

  loadDotEnv();
  const resolved = resolveMailflowConfig(args);
  if (args.command === "doctor") {
    await runDoctor(resolved.server.host as string, resolved.server.port as number, resolved.server.apiToken);
    return;
  }

  for (const warning of resolved.warnings) process.stderr.write(`[mailflow] warning: ${warning}\n`);
  const server = createMailflowServer(resolved.server);
  const listening = await server.listen();
  process.stdout.write(`[mailflow] v${VERSION} listening at ${listening.url}\n`);
  process.stdout.write(`[mailflow] database: ${resolved.server.databasePath}\n`);

  const legacyAbort = new AbortController();
  if (resolved.legacy) {
    const manifestUrl = process.env.MAILFLOW_PUBLIC_URL || listening.url;
    void maintainLegacyCapability(
      new WinConsoleCapabilityClient({
        baseUrl: resolved.legacy.winConsoleUrl,
        token: resolved.legacy.pluginToken,
        heartbeatIntervalMs: resolved.legacy.heartbeatIntervalMs,
      }),
      createMailflowCapabilityManifest(manifestUrl, { panelPath: "/" }),
      legacyAbort.signal,
    );
  }

  let closing = false;
  const close = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    process.stdout.write(`[mailflow] ${signal}; shutting down\n`);
    legacyAbort.abort();
    await server.close();
  };
  process.once("SIGINT", () => void close("SIGINT"));
  process.once("SIGTERM", () => void close("SIGTERM"));
}

async function maintainLegacyCapability(
  client: WinConsoleCapabilityClient,
  manifest: ReturnType<typeof createMailflowCapabilityManifest>,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await client.registerAndHeartbeat(manifest, {
        signal,
        onError: (error) => process.stderr.write(`[mailflow] win-console heartbeat: ${error.message}\n`),
      });
    } catch (error) {
      if (signal.aborted) return;
      process.stderr.write(`[mailflow] win-console registration: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    await abortableDelay(30_000, signal);
  }
}

async function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((finish) => {
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      finish();
    }
  });
}

function parseArgs(argv: string[]): ParsedArgs {
  let command: ParsedArgs["command"] = "serve";
  const first = argv[0];
  let offset = 0;
  if (first && !first.startsWith("-")) {
    if (first === "serve" || first === "doctor" || first === "init") command = first;
    else if (first === "help") command = "help";
    else if (first === "version") command = "version";
    else throw new Error(`Unknown command: ${first}`);
    offset = 1;
  }
  const options: ParsedArgs = { command };
  for (let index = offset; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") options.command = "help";
    else if (argument === "--version" || argument === "-v") options.command = "version";
    else if (argument === "--config") options.configPath = requireValue(argv, ++index, argument);
    else if (argument === "--host") options.host = requireValue(argv, ++index, argument);
    else if (argument === "--port") options.port = parseInteger(requireValue(argv, ++index, argument), argument, 0, 65_535);
    else if (argument === "--data-dir") options.dataDir = requireValue(argv, ++index, argument);
    else if (argument === "--database") options.databasePath = requireValue(argv, ++index, argument);
    else if (argument === "--no-worker") options.workerEnabled = false;
    else if (argument === "--output") options.output = requireValue(argv, ++index, argument);
    else if (argument === "--force") options.force = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

async function initializeEnvironment(output = ".env", force = false): Promise<void> {
  const path = resolve(output);
  const content = [
    "MAILFLOW_HOST=127.0.0.1",
    "MAILFLOW_PORT=8798",
    "MAILFLOW_DATA_DIR=.data",
    `MAILFLOW_API_TOKEN=${randomBytes(32).toString("hex")}`,
    `MAILFLOW_CONNECTOR_TOKEN=${randomBytes(32).toString("hex")}`,
    "MAILFLOW_POLL_MS=2000",
    "MAILFLOW_MAX_ATTEMPTS=5",
    "MAILFLOW_DEFAULT_WORKSPACE=",
    "OPENCODE_URL=http://127.0.0.1:4096",
    "OPENCODE_USERNAME=opencode",
    "OPENCODE_PASSWORD=",
    "OPENCODE_MAILFLOW_AGENT=mailflow-email",
    "OPENCODE_REQUIRE_SAFE_AGENT=true",
    "",
  ].join("\n");
  await writeFile(path, content, { encoding: "utf8", mode: 0o600, flag: force ? "w" : "wx" });
  process.stdout.write(`[mailflow] wrote ${path}\n`);
  process.stdout.write("[mailflow] copy MAILFLOW_CONNECTOR_TOKEN into connector.json; keep both tokens secret\n");
}

async function runDoctor(host: string, port: number, apiToken?: string): Promise<void> {
  const hostname = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const hostPart = hostname.includes(":") ? `[${hostname}]` : hostname;
  const baseUrl = `http://${hostPart}:${port}`;
  const headers = apiToken ? { authorization: `Bearer ${apiToken}` } : undefined;
  const report: Record<string, unknown> = { baseUrl, checkedAt: new Date().toISOString() };
  for (const [name, path] of [["core", "/v1/health"], ["connections", "/v1/connections"]] as const) {
    try {
      const response = await fetch(`${baseUrl}${path}`, { headers, signal: AbortSignal.timeout(10_000) });
      const text = await response.text();
      report[name] = { ok: response.ok, status: response.status, body: text ? JSON.parse(text) : undefined };
    } catch (error) {
      report[name] = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  const core = report.core as { ok?: boolean };
  if (!core.ok) process.exitCode = 1;
}

function printHelp(): void {
  process.stdout.write([
    `Mailflow ${VERSION}`,
    "",
    "Usage:",
    "  mailflow serve [--config FILE] [--host HOST] [--port PORT] [--data-dir DIR]",
    "  mailflow doctor [--config FILE]",
    "  mailflow init [--output .env] [--force]",
    "  mailflow version",
    "",
    "serve auto-loads .env, applies an optional JSON config, then lets environment variables win.",
    "Use --no-worker only for diagnostics. Secrets should be passed through the environment, not CLI flags.",
  ].join("\n") + "\n");
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value) throw new Error(`${flag} requires a value`);
  return value;
}

function parseInteger(value: string, flag: string, minimum: number, maximum: number): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${flag} must be between ${minimum} and ${maximum}`);
  }
  return parsed;
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  main().catch((error: unknown) => {
    process.stderr.write(`[mailflow] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
