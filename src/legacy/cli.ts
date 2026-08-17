#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyLegacyMigration } from "./apply.js";
import { buildLegacyMigration, createMigrationReport } from "./importer.js";
import type { LegacyMigrationBundle, LegacyMigrationReport } from "./types.js";

interface CliOptions {
  rulesPath?: string;
  statePath?: string;
  apply: boolean;
  reportPath?: string;
  outputPath?: string;
  baseUrl: string;
  token?: string;
  timeoutMs: number;
  allowInsecureRemote: boolean;
  help: boolean;
}

export async function main(argv = process.argv.slice(2)): Promise<LegacyMigrationReport | undefined> {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return undefined;
  }
  if (!options.rulesPath || !options.statePath) {
    throw new Error("Both --rules and --state are required; source files are only read and are never modified");
  }
  const rulesPath = resolve(options.rulesPath);
  const statePath = resolve(options.statePath);
  const [rulesText, stateText] = await Promise.all([readFile(rulesPath, "utf8"), readFile(statePath, "utf8")]);
  const bundle = buildLegacyMigration({ rulesText, stateText, rulesPath, statePath });

  if (options.outputPath) {
    const outputPath = resolve(options.outputPath);
    assertNotSource(outputPath, rulesPath, statePath);
    await writeJsonAtomic(outputPath, bundle);
  }

  let applied: unknown;
  if (options.apply) {
    applied = await applyLegacyMigration(bundle, {
      baseUrl: options.baseUrl,
      token: options.token,
      timeoutMs: options.timeoutMs,
      allowInsecureRemote: options.allowInsecureRemote,
    });
  }
  const report = createMigrationReport(bundle, options.apply ? "apply" : "dry-run", applied);
  if (options.reportPath) {
    const reportPath = resolve(options.reportPath);
    assertNotSource(reportPath, rulesPath, statePath);
    await writeJsonAtomic(reportPath, report);
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    apply: false,
    baseUrl: process.env.MAILFLOW_BASE_URL ?? process.env.MAILFLOW_CORE_URL ?? "http://127.0.0.1:8798",
    token: process.env.MAILFLOW_MIGRATION_TOKEN ?? process.env.MAILFLOW_API_TOKEN,
    timeoutMs: parsePositiveInteger(process.env.MAILFLOW_MIGRATION_TIMEOUT_MS, 30_000),
    allowInsecureRemote: process.env.MAILFLOW_ALLOW_INSECURE_REMOTE === "1",
    help: false,
  };
  let explicitDryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--rules") options.rulesPath = requireValue(argv, ++index, argument);
    else if (argument === "--state") options.statePath = requireValue(argv, ++index, argument);
    else if (argument === "--report") options.reportPath = requireValue(argv, ++index, argument);
    else if (argument === "--output") options.outputPath = requireValue(argv, ++index, argument);
    else if (argument === "--core-url" || argument === "--base-url") {
      options.baseUrl = requireValue(argv, ++index, argument);
    } else if (argument === "--timeout-ms") {
      options.timeoutMs = parsePositiveInteger(requireValue(argv, ++index, argument), 30_000);
    } else if (argument === "--allow-insecure-remote") options.allowInsecureRemote = true;
    else if (argument === "--dry-run") explicitDryRun = true;
    else if (argument === "--apply") options.apply = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (explicitDryRun && options.apply) throw new Error("--dry-run and --apply are mutually exclusive");
  return options;
}

function printHelp(): void {
  process.stdout.write(
    [
      "Usage:",
      "  mailflow-migrate-win-console --rules RULES.json --state mailflow-state.json [--dry-run]",
      "  mailflow-migrate-win-console --rules RULES.json --state mailflow-state.json --apply",
      "",
      "Options:",
      "  --dry-run            Validate and report only (the default)",
      "  --apply              Explicitly POST the immutable import bundle to Mailflow Core",
      "  --report PATH        Write a redacted JSON report (raw source JSON is excluded)",
      "  --output PATH        Write the full import bundle including source snapshots",
      "  --core-url URL       Core API URL (default http://127.0.0.1:8798)",
      "  --timeout-ms MS      Core request timeout",
      "",
      "Token: MAILFLOW_MIGRATION_TOKEN or MAILFLOW_API_TOKEN. Source files are never modified.",
    ].join("\n") + "\n",
  );
}

async function writeJsonAtomic(path: string, value: LegacyMigrationBundle | LegacyMigrationReport): Promise<void> {
  const temporary = resolve(dirname(path), `.${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}.tmp`);
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}

function assertNotSource(target: string, rulesPath: string, statePath: string): void {
  if (target === rulesPath || target === statePath) {
    throw new Error("Refusing to overwrite a legacy source file; choose a different --report/--output path");
  }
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
    process.stderr.write(`[mailflow-migrate] ${message}\n`);
    process.exitCode = 1;
  });
}
