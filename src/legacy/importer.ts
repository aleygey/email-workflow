import { createHash } from "node:crypto";
import { basename } from "node:path";
import type {
  LegacyMigrationBundle,
  LegacyMigrationIssue,
  LegacyMigrationReport,
  LegacyQueueTargetStatus,
  MigratedLegacyQueueItem,
  MigratedLegacyReceipt,
  MigratedLegacyRule,
} from "./types.js";

export interface BuildLegacyMigrationInput {
  rulesText: string;
  stateText: string;
  rulesPath?: string;
  statePath?: string;
  generatedAt?: string;
}

export class LegacyImportError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "LegacyImportError";
    this.code = code;
  }
}

export function buildLegacyMigration(input: BuildLegacyMigrationInput): LegacyMigrationBundle {
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const rulesDocument = parseJsonDocument(input.rulesText, "rules");
  const stateDocument = parseJsonDocument(input.stateText, "state");
  const legacyRules = extractRules(rulesDocument);
  const state = requireObject(stateDocument, "Legacy state root must be a JSON object");
  const issues: LegacyMigrationIssue[] = [];
  const rules = migrateRules(legacyRules, issues);
  const ruleIds = new Map(rules.map((rule) => [rule.legacyId, rule.newId]));
  const receipts = migrateProcessed(state, ruleIds, issues);
  const queueItems = migrateQueue(state, ruleIds, issues);
  const checkpoints = extractCheckpoints(state, generatedAt);
  const rulesHash = sha256(input.rulesText);
  const stateHash = sha256(input.stateText);
  const sourceHash = sha256(`win-console\0${rulesHash}\0${stateHash}`);

  return {
    format: "mailflow.legacy-import/v1",
    generatedAt,
    sourceHash,
    source: {
      rules: {
        path: input.rulesPath ?? "rules.json",
        sha256: rulesHash,
        byteLength: Buffer.byteLength(input.rulesText, "utf8"),
        rawJson: input.rulesText,
      },
      state: {
        path: input.statePath ?? "mailflow-state.json",
        sha256: stateHash,
        byteLength: Buffer.byteLength(input.stateText, "utf8"),
        rawJson: input.stateText,
      },
    },
    rules,
    receipts,
    queueItems,
    checkpoints,
    issues,
  };
}

export function createMigrationReport(
  bundle: LegacyMigrationBundle,
  mode: "dry-run" | "apply" = "dry-run",
  applied?: unknown,
): LegacyMigrationReport {
  const queueByStatus: Record<string, number> = {};
  for (const item of bundle.queueItems) queueByStatus[item.status] = (queueByStatus[item.status] ?? 0) + 1;
  const withoutRaw = ({ rawJson: _rawJson, ...source }: LegacyMigrationBundle["source"]["rules"]) => ({
    ...source,
    path: source.path,
  });
  return {
    format: "mailflow.legacy-report/v1",
    mode,
    generatedAt: bundle.generatedAt,
    sourceHash: bundle.sourceHash,
    sources: { rules: withoutRaw(bundle.source.rules), state: withoutRaw(bundle.source.state) },
    summary: {
      rules: bundle.rules.length,
      enabledRules: bundle.rules.filter((rule) => rule.enabled).length,
      disabledRules: bundle.rules.filter((rule) => !rule.enabled).length,
      receipts: bundle.receipts.length,
      queueItems: bundle.queueItems.length,
      queueByStatus,
      warnings: bundle.issues.filter((issue) => issue.severity === "warning").length,
      errors: bundle.issues.filter((issue) => issue.severity === "error").length,
    },
    mappings: {
      rules: bundle.rules.map(({ legacyId, newId, enabled }) => ({ legacyId, newId, enabled })),
      queueItems: bundle.queueItems.map(({ legacyQueueId, newId, legacyStatus, status }) => ({
        legacyQueueId,
        newId,
        legacyStatus,
        status,
      })),
    },
    issues: bundle.issues,
    ...(applied === undefined ? {} : { applied: summarizeApplyResponse(applied) }),
  };
}

function parseJsonDocument(text: string, label: string): unknown {
  try {
    return JSON.parse(stripBom(text)) as unknown;
  } catch (error) {
    throw new LegacyImportError("INVALID_JSON", `Could not parse legacy ${label} JSON`, { cause: error });
  }
}

function extractRules(document: unknown): unknown[] {
  let candidate: unknown = document;
  for (let depth = 0; depth < 5; depth += 1) {
    if (Array.isArray(candidate)) return candidate;
    if (typeof candidate === "string") {
      candidate = parseJsonDocument(candidate, "rulesJson");
      continue;
    }
    if (!isRecord(candidate)) break;
    const direct = firstDefined(candidate, ["rulesJson", "rules", "mailflowRules"]);
    if (direct !== undefined) {
      candidate = direct;
      continue;
    }
    const nested = findNamedValue(candidate, new Set(["rulesJson", "mailflowRules"]), 4);
    if (nested !== undefined) {
      candidate = nested;
      continue;
    }
    break;
  }
  throw new LegacyImportError(
    "INVALID_RULES",
    "Legacy rules input must be an array, a JSON-encoded array, or an object containing rulesJson",
  );
}

function migrateRules(values: unknown[], issues: LegacyMigrationIssue[]): MigratedLegacyRule[] {
  const result: MigratedLegacyRule[] = [];
  const seenIds = new Set<string>();
  for (let index = 0; index < values.length; index += 1) {
    const rawValue = values[index];
    if (!isRecord(rawValue)) {
      issues.push({
        severity: "error",
        code: "INVALID_RULE",
        path: `rules[${index}]`,
        message: "Rule is not an object and was not imported",
      });
      continue;
    }
    const legacyIdBase = firstString(rawValue, ["id", "ruleId"]) ?? `rule-${index + 1}`;
    const legacyId = uniqueLegacyId(legacyIdBase, seenIds, issues, index);
    const path = `rules[${index}]`;
    const migrated = migrateRule(rawValue, legacyId, index, path, issues);
    result.push(migrated);
  }
  return result;
}

function migrateRule(
  raw: Record<string, unknown>,
  legacyId: string,
  sourceIndex: number,
  path: string,
  issues: LegacyMigrationIssue[],
): MigratedLegacyRule {
  const matchSource = isRecord(raw.match) ? raw.match : {};
  const actionSource = isRecord(raw.action) ? raw.action : {};
  const includeSource = isRecord(raw.include) ? raw.include : {};
  const name = firstString(raw, ["name", "title"]) ?? legacyId;
  let enabled = firstBoolean(raw, ["enabled"], true);
  const actionValue = typeof raw.action === "string" ? raw.action : firstString(actionSource, ["kind", "type", "action"]);
  const actionKind = normalizeAction(actionValue);
  if (!actionKind) {
    enabled = false;
    issues.push({
      severity: "error",
      code: "UNSUPPORTED_ACTION",
      path: `${path}.action`,
      message: `Unsupported or missing legacy action ${JSON.stringify(actionValue)}; rule was imported disabled`,
    });
  }

  const subjectRegex =
    firstString(matchSource, ["subjectRegex", "regex"]) ?? firstString(raw, ["subjectRegex", "regex"]);
  let importableSubjectRegex = subjectRegex;
  if (subjectRegex) {
    try {
      void new RegExp(subjectRegex, "iu");
    } catch {
      // Keep the exact invalid value in raw/metadata, but remove it from the
      // disabled normalized definition so Core can persist the rule for repair.
      importableSubjectRegex = undefined;
      enabled = false;
      issues.push({
        severity: "error",
        code: "INVALID_SUBJECT_REGEX",
        path: `${path}.match.subjectRegex`,
        message: "Invalid JavaScript regular expression; rule was imported disabled",
      });
    }
  }

  const prompt = firstString(raw, ["prompt", "promptTemplate"]) ?? firstString(actionSource, ["prompt", "promptTemplate"]) ?? "";
  const sessionId = firstString(raw, ["sessionId", "pinnedSessionId"]) ?? firstString(actionSource, ["sessionId", "pinnedSessionId"]);
  const folder =
    firstString(raw, ["folder", "folderPath"]) ??
    (isRecord(raw.source) ? firstString(raw.source, ["folder"]) : undefined);
  const folders = readFolders(raw, folder);
  const maxPerScan = firstNumber(raw, ["maxPerScan", "batchLimit"]);
  const timeoutMs = firstNumber(raw, ["timeoutMs", "dispatchTimeoutMs"]) ?? 10 * 60 * 1_000;
  const mappedKeys = new Set([
    "id",
    "ruleId",
    "name",
    "title",
    "enabled",
    "folder",
    "folderPath",
    "source",
    "match",
    "fromContains",
    "senderContains",
    "from",
    "subjectContains",
    "subject",
    "subjectRegex",
    "regex",
    "unreadOnly",
    "action",
    "prompt",
    "promptTemplate",
    "include",
    "includeSubject",
    "includeFrom",
    "includeSender",
    "includeReceived",
    "includeReceivedAt",
    "includeBody",
    "includeAttachments",
    "model",
    "agent",
    "workspace",
    "sessionId",
    "pinnedSessionId",
    "maxPerScan",
    "batchLimit",
    "timeoutMs",
    "dispatchTimeoutMs",
    "replyMode",
  ]);
  const unmappedFields = Object.keys(raw).filter((key) => !mappedKeys.has(key));

  const definition: Record<string, unknown> = {
    id: deterministicId("rule", legacyId),
    name,
    enabled,
    source: { folders },
    folder,
    match: compactObject({
      fromContains:
        firstString(matchSource, ["fromContains", "senderContains", "from", "sender"]) ??
        firstString(raw, ["fromContains", "senderContains", "from"]),
      subjectContains:
        firstString(matchSource, ["subjectContains", "subject"]) ?? firstString(raw, ["subjectContains", "subject"]),
      subjectRegex: importableSubjectRegex,
      unreadOnly:
        firstBooleanOptional(matchSource, ["unreadOnly"]) ?? firstBooleanOptional(raw, ["unreadOnly"]) ?? false,
    }),
    action: compactObject({
      // A disabled compatibility shell must still be schema-valid so it can be
      // shown and repaired in the new UI. The unsupported original stays in
      // metadata/raw and can never execute while disabled.
      kind: actionKind ?? "trigger-session",
      workspace: firstString(actionSource, ["workspace"]) ?? firstString(raw, ["workspace"]),
      sessionStrategy: sessionId ? "pinned-session" : "per-message",
      pinnedSessionId: sessionId,
      prompt,
      promptTemplate: prompt,
      renderer: "legacy-placeholder-v1",
      model: firstDefined(actionSource, ["model"]) ?? raw.model,
      agent: firstString(actionSource, ["agent"]) ?? firstString(raw, ["agent"]),
      permissionProfile: actionKind === "ai-review-reply" ? "mail-approval-required" : "mail-untrusted",
      replyMode:
        normalizeReplyMode(firstString(actionSource, ["replyMode"]) ?? firstString(raw, ["replyMode"])) ?? "reply",
    }),
    prompt,
    sessionId,
    include: {
      subject: readInclude(includeSource, raw, ["subject", "includeSubject"], true),
      from: readInclude(includeSource, raw, ["from", "sender", "includeFrom", "includeSender"], true),
      receivedAt: readInclude(
        includeSource,
        raw,
        ["receivedAt", "received", "includeReceived", "includeReceivedAt"],
        true,
      ),
      body: readInclude(includeSource, raw, ["body", "includeBody"], true),
      attachments: readAttachmentInclude(includeSource, raw),
    },
    policy: { reply: actionKind === "ai-review-reply" ? "approval-required" : "forbidden" },
    limits: compactObject({ maxPerBatch: maxPerScan }),
    metadata: {
      legacy: {
        source: "win-console",
        sourceIndex,
        legacyId,
        maxPerScan,
        dispatchTimeoutMs: timeoutMs,
        promptRenderer: "legacy-placeholder-v1",
        promptPlaceholders: findLegacyPlaceholders(prompt),
        unsupportedAction: actionKind ? undefined : actionValue,
        invalidSubjectRegex: importableSubjectRegex === undefined ? subjectRegex : undefined,
        unmappedFields,
      },
    },
  };
  return {
    legacyId,
    newId: String(definition.id),
    name,
    enabled,
    definition,
    promptHash: sha256(prompt),
    raw,
    unmappedFields,
  };
}

function migrateProcessed(
  state: Record<string, unknown>,
  ruleIds: Map<string, string>,
  issues: LegacyMigrationIssue[],
): MigratedLegacyReceipt[] {
  const processedValue = firstDefined(state, ["processed", "processedByRule", "processedEntryIds"]);
  if (processedValue === undefined) return [];
  if (!isRecord(processedValue)) {
    issues.push({
      severity: "error",
      code: "INVALID_PROCESSED",
      path: "state.processed",
      message: "processed must be an object keyed by rule ID",
    });
    return [];
  }
  const receipts: MigratedLegacyReceipt[] = [];
  const seen = new Set<string>();
  for (const [legacyRuleId, rawEntries] of Object.entries(processedValue)) {
    const entries = Array.isArray(rawEntries)
      ? rawEntries
      : isRecord(rawEntries) && Array.isArray(rawEntries.entries)
        ? rawEntries.entries
        : [];
    if (!Array.isArray(rawEntries) && entries.length === 0) {
      issues.push({
        severity: "warning",
        code: "INVALID_PROCESSED_RULE",
        path: `state.processed.${legacyRuleId}`,
        message: "Processed entry list was not an array and was skipped",
      });
    }
    for (let index = 0; index < entries.length; index += 1) {
      const item = entries[index];
      const entryId = typeof item === "string" ? item : isRecord(item) ? firstString(item, ["entryId", "id"]) : undefined;
      if (!entryId) {
        issues.push({
          severity: "warning",
          code: "INVALID_PROCESSED_ENTRY",
          path: `state.processed.${legacyRuleId}[${index}]`,
          message: "Processed entry without an EntryID was skipped",
        });
        continue;
      }
      const dedupeKey = sha256(`win-console\0${legacyRuleId}\0${entryId}`);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      receipts.push({
        legacyRuleId,
        newRuleId: ruleIds.get(legacyRuleId),
        legacyEntryId: entryId,
        dedupeKey,
        status: "processed",
        sourceIndex: index,
      });
    }
  }
  return receipts;
}

function migrateQueue(
  state: Record<string, unknown>,
  ruleIds: Map<string, string>,
  issues: LegacyMigrationIssue[],
): MigratedLegacyQueueItem[] {
  const sources = collectQueueSources(state);
  const output: MigratedLegacyQueueItem[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (let index = 0; index < source.items.length; index += 1) {
      const rawValue = source.items[index];
      if (!isRecord(rawValue)) {
        issues.push({
          severity: "warning",
          code: "INVALID_QUEUE_ITEM",
          path: `state.${source.key}[${index}]`,
          message: "Queue item was not an object and was skipped",
        });
        continue;
      }
      const legacyQueueId = firstString(rawValue, ["id", "queueId", "approvalId"]) ?? `${source.key}-${index + 1}`;
      const fingerprint = sha256(stableStringify(rawValue));
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      const legacyStatus = (firstString(rawValue, ["status", "state"]) ?? source.defaultStatus).toLowerCase();
      const status = mapQueueStatus(legacyStatus, rawValue);
      const legacyRuleId = firstString(rawValue, ["ruleId"]);
      output.push({
        legacyQueueId,
        newId: deterministicId("legacy_queue", `${legacyQueueId}\0${fingerprint}`),
        legacyStatus,
        status,
        legacyEntryId: firstString(rawValue, ["entryId", "mailEntryId", "messageId"]),
        legacyRuleId,
        newRuleId: legacyRuleId ? ruleIds.get(legacyRuleId) : undefined,
        ruleName: firstString(rawValue, ["ruleName"]),
        sessionId: firstString(rawValue, ["sessionId", "openCodeSessionId", "opencodeSessionId"]),
        draft: extractDraft(rawValue),
        error: firstDefined(rawValue, ["error", "errorMessage", "lastError"]),
        createdAt: firstString(rawValue, ["createdAt", "queuedAt", "requestedAt"]),
        updatedAt: firstString(rawValue, ["updatedAt", "modifiedAt"]),
        completedAt: firstString(rawValue, ["completedAt", "sentAt", "rejectedAt"]),
        requiresReconciliation: status === "send_unknown",
        automaticRetryAllowed: status !== "send_unknown",
        raw: rawValue,
      });
      if (status === "send_unknown") {
        issues.push({
          severity: "warning",
          code: "SEND_RECONCILIATION_REQUIRED",
          path: `state.${source.key}[${index}]`,
          message: `Legacy sending item ${legacyQueueId} became send_unknown and must not be retried automatically`,
        });
      }
    }
  }
  return output;
}

function collectQueueSources(
  state: Record<string, unknown>,
): Array<{ key: string; items: unknown[]; defaultStatus: string }> {
  const definitions = [
    ["queue", "pending"],
    ["pending", "pending"],
    ["pendingReplies", "pending"],
    ["approvalQueue", "pending"],
    ["history", "done"],
    ["queueHistory", "done"],
  ] as const;
  const sources: Array<{ key: string; items: unknown[]; defaultStatus: string }> = [];
  for (const [key, defaultStatus] of definitions) {
    const value = state[key];
    if (Array.isArray(value)) sources.push({ key, items: value, defaultStatus });
    else if (isRecord(value)) sources.push({ key, items: Object.values(value), defaultStatus });
  }
  return sources;
}

function mapQueueStatus(status: string, raw: Record<string, unknown>): LegacyQueueTargetStatus {
  switch (status) {
    case "pending":
    case "queued":
    case "awaiting_approval":
    case "awaiting-approval":
      return "awaiting_approval";
    case "sending":
    case "send_unknown":
    case "send-unknown":
      return "send_unknown";
    case "sent":
      return "sent";
    case "done":
    case "complete":
    case "completed":
    case "success":
    case "succeeded":
      return firstDefined(raw, ["sentAt", "providerReceipt", "outlookDraftId"]) !== undefined ? "sent" : "succeeded";
    case "rejected":
    case "cancelled":
    case "canceled":
      return "rejected";
    case "error":
    case "failed":
    case "dead_letter":
    case "dead-letter":
      return "failed";
    default:
      return "failed";
  }
}

function extractDraft(raw: Record<string, unknown>): unknown {
  const draft = firstDefined(raw, ["draft", "replyDraft"]);
  if (draft !== undefined) return draft;
  const body = firstString(raw, ["draftBody", "replyBody", "response", "content"]);
  const subject = firstString(raw, ["draftSubject", "replySubject"]);
  if (body === undefined && subject === undefined) return undefined;
  return compactObject({ body, subject });
}

function extractCheckpoints(state: Record<string, unknown>, generatedAt: string): Record<string, unknown> {
  return compactObject({
    baseline: state.baseline,
    baselines: state.baselines,
    checkpoints: state.checkpoints,
    initializedRules: state.initializedRules,
    lastScanAt: state.lastScanAt,
    migratedAt: generatedAt,
    requiresMailboxBaseline: true,
  });
}

function readFolders(raw: Record<string, unknown>, folder: string | undefined): string[] {
  if (isRecord(raw.source) && Array.isArray(raw.source.folders)) {
    return raw.source.folders.filter((item): item is string => typeof item === "string");
  }
  if (Array.isArray(raw.folders)) return raw.folders.filter((item): item is string => typeof item === "string");
  return folder ? [folder] : [];
}

function readInclude(
  include: Record<string, unknown>,
  raw: Record<string, unknown>,
  keys: string[],
  fallback: boolean,
): boolean {
  const nested = firstBooleanOptional(include, keys);
  if (nested !== undefined) return nested;
  const root = firstBooleanOptional(raw, keys);
  return root ?? fallback;
}

function readAttachmentInclude(include: Record<string, unknown>, raw: Record<string, unknown>): string {
  const value = firstDefined(include, ["attachments", "includeAttachments"]) ?? raw.includeAttachments;
  if (value === true) return "content";
  if (value === false || value === undefined || value === "none") return "none";
  if (value === "metadata" || value === "metadata-only") return "metadata-only";
  if (value === "content") return "content";
  return "none";
}

function normalizeAction(value: string | undefined): "notify" | "trigger-session" | "ai-review-reply" | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase().replaceAll("_", "-");
  if (normalized === "notify" || normalized === "notification") return "notify";
  if (normalized === "trigger-session" || normalized === "triggersession" || normalized === "session") {
    return "trigger-session";
  }
  if (
    normalized === "ai-review-reply" ||
    normalized === "aireviewreply" ||
    normalized === "review-reply" ||
    normalized === "reply"
  ) {
    return "ai-review-reply";
  }
  return undefined;
}

function normalizeReplyMode(value: string | undefined): "reply" | "replyAll" | undefined {
  if (!value) return undefined;
  const normalized = value.toLowerCase().replaceAll("-", "");
  if (normalized === "reply") return "reply";
  if (normalized === "replyall") return "replyAll";
  return undefined;
}

function findLegacyPlaceholders(prompt: string): string[] {
  const allowed = new Set(["subject", "from", "received", "body"]);
  const output = new Set<string>();
  for (const match of prompt.matchAll(/\{([^{}]+)\}/gu)) {
    const name = match[1];
    if (name && allowed.has(name)) output.add(name);
  }
  return [...output];
}

function uniqueLegacyId(
  value: string,
  seen: Set<string>,
  issues: LegacyMigrationIssue[],
  index: number,
): string {
  if (!seen.has(value)) {
    seen.add(value);
    return value;
  }
  const unique = `${value}#${index + 1}`;
  seen.add(unique);
  issues.push({
    severity: "warning",
    code: "DUPLICATE_RULE_ID",
    path: `rules[${index}].id`,
    message: `Duplicate legacy rule ID ${value} was namespaced as ${unique}`,
  });
  return unique;
}

function deterministicId(prefix: string, source: string): string {
  return `${prefix}_${sha256(source).slice(0, 32)}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, sortValue(item)]),
    );
  }
  return value;
}

function compactObject(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function summarizeApplyResponse(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const allowed = ["importId", "duplicate", "accepted", "staged", "applied", "persisted", "sourceHash"];
  return Object.fromEntries(allowed.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));
}

function findNamedValue(
  value: Record<string, unknown>,
  keys: Set<string>,
  depth: number,
): unknown {
  for (const [key, item] of Object.entries(value)) if (keys.has(key)) return item;
  if (depth <= 0) return undefined;
  for (const item of Object.values(value)) {
    if (!isRecord(item)) continue;
    const found = findNamedValue(item, keys, depth - 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function requireObject(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) throw new LegacyImportError("INVALID_STATE", message);
  return value;
}

function firstDefined(value: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) if (value[key] !== undefined) return value[key];
  return undefined;
}

function firstString(value: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

function firstBoolean(value: Record<string, unknown>, keys: string[], fallback: boolean): boolean {
  return firstBooleanOptional(value, keys) ?? fallback;
}

function firstBooleanOptional(value: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) if (typeof value[key] === "boolean") return value[key] as boolean;
  return undefined;
}

function firstNumber(value: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      const parsed = Number(candidate);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function describeLegacySourcePath(path: string): string {
  return basename(path);
}
