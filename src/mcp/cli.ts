#!/usr/bin/env node

import { MailflowCoreClient } from "./core-client.js";
import { MailflowMcpServer, runStdioServer } from "./server.js";
import { MailflowToolExecutor } from "./tools.js";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface CliOptions {
  baseUrl: string;
  token?: string;
  timeoutMs: number;
  allowInsecureRemote: boolean;
  help: boolean;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(
      [
        "Usage: mailflow-mcp [--base-url URL] [--timeout-ms MS] [--allow-insecure-remote]",
        "",
        "Environment:",
        "  MAILFLOW_BASE_URL / MAILFLOW_CORE_URL   Core API URL (default http://127.0.0.1:8798)",
        "  MAILFLOW_MCP_TOKEN / MAILFLOW_API_TOKEN Bearer token (recommended; never logged)",
        "  MAILFLOW_MCP_TIMEOUT_MS                 Request timeout",
        "",
        "The process speaks newline-delimited MCP JSON-RPC on stdin/stdout.",
      ].join("\n") + "\n",
    );
    return;
  }
  const core = new MailflowCoreClient(options);
  const server = new MailflowMcpServer(new MailflowToolExecutor(core), {
    version: process.env.npm_package_version ?? "0.1.0",
  });
  await runStdioServer(server);
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    baseUrl: process.env.MAILFLOW_BASE_URL ?? process.env.MAILFLOW_CORE_URL ?? "http://127.0.0.1:8798",
    token: process.env.MAILFLOW_MCP_TOKEN ?? process.env.MAILFLOW_API_TOKEN,
    timeoutMs: parsePositiveInteger(process.env.MAILFLOW_MCP_TIMEOUT_MS, 15_000),
    allowInsecureRemote: process.env.MAILFLOW_ALLOW_INSECURE_REMOTE === "1",
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--allow-insecure-remote") options.allowInsecureRemote = true;
    else if (argument === "--base-url") options.baseUrl = requireValue(argv, ++index, argument);
    else if (argument === "--timeout-ms") options.timeoutMs = parsePositiveInteger(requireValue(argv, ++index, argument), 15_000);
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value) throw new Error(`${flag} requires a value`);
  return value;
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`Expected a positive integer, got: ${value}`);
  return parsed;
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[mailflow-mcp] ${message}\n`);
    process.exitCode = 1;
  });
}
