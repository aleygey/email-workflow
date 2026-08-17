import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { MailflowServerOptions } from "./server/index.js";

export interface MailflowFileConfig {
  server?: {
    host?: string;
    port?: number;
    dataDir?: string;
    databasePath?: string;
  };
  security?: {
    apiToken?: string;
    connectorToken?: string;
    allowUnauthenticatedLoopback?: boolean;
  };
  opencode?: {
    baseUrl?: string;
    username?: string;
    password?: string;
    defaultWorkspace?: string;
    defaultAgent?: string;
    requireSafeAgent?: boolean;
    allowInsecureRemote?: boolean;
  };
  worker?: {
    pollMs?: number;
    maxAttempts?: number;
    enabled?: boolean;
  };
  legacy?: {
    winConsoleUrl?: string;
    pluginToken?: string;
    heartbeatIntervalMs?: number;
  };
}

export interface ResolveConfigOptions {
  configPath?: string;
  host?: string;
  port?: number;
  dataDir?: string;
  databasePath?: string;
  workerEnabled?: boolean;
}

export interface ResolvedMailflowConfig {
  server: MailflowServerOptions;
  file?: MailflowFileConfig;
  configPath?: string;
  dataDir: string;
  warnings: string[];
  legacy?: {
    winConsoleUrl: string;
    pluginToken?: string;
    heartbeatIntervalMs: number;
  };
}

export function loadDotEnv(path = resolve(process.cwd(), ".env")): boolean {
  if (!existsSync(path)) return false;
  const text = readFileSync(path, "utf8");
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const matched = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
    if (!matched) continue;
    const [, key, rawValue] = matched;
    if (process.env[key] !== undefined) continue;
    process.env[key] = parseEnvValue(rawValue);
  }
  return true;
}

export function resolveMailflowConfig(options: ResolveConfigOptions = {}): ResolvedMailflowConfig {
  const configPath = options.configPath ? resolve(options.configPath) : undefined;
  const file = configPath ? readConfig(configPath) : undefined;
  const baseDirectory = configPath ? dirname(configPath) : process.cwd();
  const configuredDataDir = options.dataDir ?? process.env.MAILFLOW_DATA_DIR ?? file?.server?.dataDir ?? ".data";
  const dataDir = resolve(baseDirectory, configuredDataDir);
  const configuredDatabase = options.databasePath ?? process.env.MAILFLOW_DATABASE_PATH ?? file?.server?.databasePath;
  const databasePath = configuredDatabase ? resolve(baseDirectory, configuredDatabase) : resolve(dataDir, "mailflow.sqlite");
  const host = options.host ?? process.env.MAILFLOW_HOST ?? file?.server?.host ?? "127.0.0.1";
  const port = options.port ?? integer(process.env.MAILFLOW_PORT, file?.server?.port ?? 8798, "MAILFLOW_PORT", 0, 65_535);
  const apiToken = process.env.MAILFLOW_API_TOKEN ?? file?.security?.apiToken;
  const connectorToken = process.env.MAILFLOW_CONNECTOR_TOKEN ?? file?.security?.connectorToken;
  const warnings: string[] = [];
  if (apiToken && connectorToken && apiToken === connectorToken) {
    warnings.push("API and connector tokens are identical; startup will reject shared credentials");
  }

  const winConsoleUrl = process.env.WINCONSOLE_URL ?? file?.legacy?.winConsoleUrl;
  return {
    file,
    configPath,
    dataDir,
    warnings,
    legacy: winConsoleUrl ? {
      winConsoleUrl,
      pluginToken: process.env.WINCONSOLE_PLUGIN_TOKEN ?? file?.legacy?.pluginToken,
      heartbeatIntervalMs: integer(
        process.env.WINCONSOLE_HEARTBEAT_MS,
        file?.legacy?.heartbeatIntervalMs ?? 15_000,
        "WINCONSOLE_HEARTBEAT_MS",
        500,
        300_000,
      ),
    } : undefined,
    server: {
      host,
      port,
      databasePath,
      apiToken,
      connectorToken,
      allowUnauthenticatedLoopback: booleanValue(
        process.env.MAILFLOW_ALLOW_UNAUTHENTICATED_LOOPBACK,
        file?.security?.allowUnauthenticatedLoopback ?? false,
      ),
      defaultWorkspace: process.env.MAILFLOW_DEFAULT_WORKSPACE ?? file?.opencode?.defaultWorkspace ?? "",
      pollMs: integer(process.env.MAILFLOW_POLL_MS, file?.worker?.pollMs ?? 2_000, "MAILFLOW_POLL_MS", 100, 3_600_000),
      maxAttempts: integer(process.env.MAILFLOW_MAX_ATTEMPTS, file?.worker?.maxAttempts ?? 5, "MAILFLOW_MAX_ATTEMPTS", 1, 100),
      workerEnabled: options.workerEnabled ?? file?.worker?.enabled ?? true,
      openCodeOptions: {
        baseUrl: process.env.OPENCODE_URL ?? file?.opencode?.baseUrl ?? "http://127.0.0.1:4096",
        username: process.env.OPENCODE_USERNAME ?? file?.opencode?.username,
        password: process.env.OPENCODE_PASSWORD ?? file?.opencode?.password,
        defaultAgent: process.env.OPENCODE_MAILFLOW_AGENT ?? file?.opencode?.defaultAgent ?? "mailflow-email",
        requireSafeAgent: booleanValue(
          process.env.OPENCODE_REQUIRE_SAFE_AGENT,
          file?.opencode?.requireSafeAgent ?? true,
        ),
        allowInsecureRemote: booleanValue(
          process.env.OPENCODE_ALLOW_INSECURE_REMOTE,
          file?.opencode?.allowInsecureRemote ?? false,
        ),
      },
    },
  };
}

function booleanValue(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  if (["1", "true", "yes", "on"].includes(value.toLocaleLowerCase())) return true;
  if (["0", "false", "no", "off"].includes(value.toLocaleLowerCase())) return false;
  throw new Error(`Expected a boolean value, received: ${value}`);
}

function readConfig(path: string): MailflowFileConfig {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Unable to read Mailflow config at ${path}`, { cause: error });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Mailflow config must be a JSON object: ${path}`);
  }
  return value as MailflowFileConfig;
}

function integer(value: string | undefined, fallback: number, name: string, minimum: number, maximum: number): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function parseEnvValue(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replaceAll("\\n", "\n").replaceAll("\\r", "\r").replaceAll("\\t", "\t").replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  const comment = value.search(/\s+#/u);
  return comment === -1 ? value : value.slice(0, comment).trimEnd();
}
