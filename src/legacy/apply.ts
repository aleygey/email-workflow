import { MailflowCoreClient, type CoreClientOptions } from "../mcp/core-client.js";
import type { LegacyMigrationBundle } from "./types.js";

export interface ApplyLegacyMigrationOptions extends CoreClientOptions {
  signal?: AbortSignal;
}

export async function applyLegacyMigration(
  bundle: LegacyMigrationBundle,
  options: ApplyLegacyMigrationOptions,
): Promise<unknown> {
  const client = new MailflowCoreClient(options);
  return client.importLegacy(bundle, bundle.sourceHash, options.signal);
}
