export type LegacyQueueTargetStatus =
  | "awaiting_approval"
  | "send_unknown"
  | "succeeded"
  | "sent"
  | "rejected"
  | "failed";

export interface LegacySourceSnapshot {
  path: string;
  sha256: string;
  byteLength: number;
  rawJson: string;
}

export interface LegacyMigrationIssue {
  severity: "warning" | "error";
  code: string;
  path: string;
  message: string;
}

export interface MigratedLegacyRule {
  legacyId: string;
  newId: string;
  name: string;
  enabled: boolean;
  definition: Record<string, unknown>;
  promptHash: string;
  raw: Record<string, unknown>;
  unmappedFields: string[];
}

export interface MigratedLegacyReceipt {
  legacyRuleId: string;
  newRuleId?: string;
  legacyEntryId: string;
  dedupeKey: string;
  status: "processed";
  sourceIndex: number;
}

export interface MigratedLegacyQueueItem {
  legacyQueueId: string;
  newId: string;
  legacyStatus: string;
  status: LegacyQueueTargetStatus;
  legacyEntryId?: string;
  legacyRuleId?: string;
  newRuleId?: string;
  ruleName?: string;
  sessionId?: string;
  draft?: unknown;
  error?: unknown;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
  requiresReconciliation: boolean;
  automaticRetryAllowed: boolean;
  raw: Record<string, unknown>;
}

export interface LegacyMigrationBundle {
  format: "mailflow.legacy-import/v1";
  generatedAt: string;
  sourceHash: string;
  source: {
    rules: LegacySourceSnapshot;
    state: LegacySourceSnapshot;
  };
  rules: MigratedLegacyRule[];
  receipts: MigratedLegacyReceipt[];
  queueItems: MigratedLegacyQueueItem[];
  checkpoints: Record<string, unknown>;
  issues: LegacyMigrationIssue[];
}

export interface LegacyMigrationReport {
  format: "mailflow.legacy-report/v1";
  mode: "dry-run" | "apply";
  generatedAt: string;
  sourceHash: string;
  sources: {
    rules: Omit<LegacySourceSnapshot, "rawJson">;
    state: Omit<LegacySourceSnapshot, "rawJson">;
  };
  summary: {
    rules: number;
    enabledRules: number;
    disabledRules: number;
    receipts: number;
    queueItems: number;
    queueByStatus: Record<string, number>;
    warnings: number;
    errors: number;
  };
  mappings: {
    rules: Array<{ legacyId: string; newId: string; enabled: boolean }>;
    queueItems: Array<{
      legacyQueueId: string;
      newId: string;
      legacyStatus: string;
      status: LegacyQueueTargetStatus;
    }>;
  };
  issues: LegacyMigrationIssue[];
  applied?: unknown;
}
