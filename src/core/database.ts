import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { nowIso } from "./util.js";

export interface OpenDatabaseOptions {
  path: string;
  migrationsDir?: string;
  busyTimeoutMs?: number;
}

export type MailflowDatabase = DatabaseSync;

export function openMailflowDatabase(options: OpenDatabaseOptions): MailflowDatabase {
  const database = new DatabaseSync(options.path);
  database.exec("PRAGMA foreign_keys = ON");
  database.exec("PRAGMA journal_mode = WAL");
  database.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(options.busyTimeoutMs ?? 5_000))}`);
  migrateDatabase(database, options.migrationsDir);
  return database;
}

export function migrateDatabase(database: MailflowDatabase, migrationsDir?: string): string[] {
  database.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  );

  const directory = migrationsDir ?? findMigrationsDirectory();
  if (!directory || !existsSync(directory)) {
    throw new Error("Mailflow migrations directory was not found; pass migrationsDir explicitly");
  }

  const applied: string[] = [];
  const files = readdirSync(directory)
    .filter((name) => /^\d+.*\.sql$/u.test(name))
    .sort((a, b) => a.localeCompare(b));
  const hasVersion = database.prepare("SELECT 1 FROM schema_migrations WHERE version = ?");
  const markVersion = database.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)");

  for (const filename of files) {
    if (hasVersion.get(filename)) continue;
    const sql = readFileSync(join(directory, filename), "utf8");
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(sql);
      markVersion.run(filename, nowIso());
      database.exec("COMMIT");
      applied.push(filename);
    } catch (error) {
      database.exec("ROLLBACK");
      throw new Error(`Failed to apply migration ${filename}`, { cause: error });
    }
  }
  return applied;
}

function findMigrationsDirectory(): string | undefined {
  const candidates = [
    resolve(process.cwd(), "migrations"),
    resolve(dirname(fileURLToPath(import.meta.url)), "../../migrations"),
    resolve(dirname(fileURLToPath(import.meta.url)), "../../../migrations"),
  ];
  return candidates.find(existsSync);
}
