import type { DatabaseSync } from "node:sqlite";
import type {
  ApprovalRecord,
  DraftRecord,
  JsonObject,
  MailEventInput,
  MailInput,
  NormalizedRule,
  NormalizedRuleAction,
  RuleActionDefinition,
  RuleActionKind,
  RuleDefinition,
  RunStatus,
  StoredMail,
  StoredRule,
  WorkflowRun,
} from "./types.js";
import {
  asString,
  isRecord,
  newId,
  normalizeEmail,
  nowIso,
  parseJson,
  sha256,
  stableStringify,
  withTransaction,
} from "./util.js";

type Row = Record<string, unknown>;

export interface CreateRunResult {
  run: WorkflowRun;
  created: boolean;
}

export interface IngestEventResult {
  eventId: string;
  mail: StoredMail;
  duplicate: boolean;
  runs: WorkflowRun[];
}

export interface ScanRuleResult {
  mode: "preview" | "baseline" | "force";
  matched: number;
  created: number;
  mails: StoredMail[];
  runs: WorkflowRun[];
}

export type ReconciliationResolution = "inspect" | "sent" | "not-sent";

export const AUTOMATIC_RECONCILE_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000] as const;

export function normalizeRule(definition: RuleDefinition, forcedId?: string): NormalizedRule {
  const id = forcedId ?? definition.id ?? newId("rule");
  const rawAction = definition.action;
  const actionObject: Record<string, unknown> = isRecord(rawAction) ? rawAction : {};
  const rawKind = typeof rawAction === "string" ? rawAction : asString(actionObject.kind);
  const kind = normalizeActionKind(rawKind);
  const sessionId = asString(actionObject.pinnedSessionId) || definition.sessionId;
  const strategyValue = asString(actionObject.sessionStrategy) || (sessionId ? "pinned-session" : "per-message");
  const sessionStrategy = normalizeSessionStrategy(strategyValue);
  const prompt = asString(actionObject.prompt) || asString(actionObject.promptTemplate) || definition.prompt || "处理这封邮件。";
  const rendererValue = asString(actionObject.renderer);
  const renderer = rendererValue === "legacy-placeholder-v1" || /\{(?:subject|from|received|body)\}/u.test(prompt)
    ? "legacy-placeholder-v1"
    : "secure-envelope-v1";
  const permissionProfile =
    asString(actionObject.permissionProfile) || definition.policy?.permissionProfile || "mail-untrusted";
  const attachments = definition.include?.attachments;
  const normalizedAttachments = attachments === true || attachments === "content"
    ? "content"
    : attachments === false || attachments === "none"
      ? "none"
      : "metadata-only";

  const action: NormalizedRuleAction = {
    kind,
    workspace: asString(actionObject.workspace) || definition.workspace || "",
    sessionStrategy,
    pinnedSessionId: sessionId || undefined,
    prompt,
    renderer,
    model: actionObject.model as NormalizedRuleAction["model"],
    agent: asString(actionObject.agent) || undefined,
    permissionProfile,
    replyMode: asString(actionObject.replyMode) === "replyAll" ? "replyAll" : "reply",
  };

  const normalized: NormalizedRule = {
    ...definition,
    id,
    name: definition.name.trim(),
    enabled: definition.enabled ?? false,
    source: {
      mailbox: definition.source?.mailbox,
      folders: definition.source?.folders ?? (definition.folder ? [definition.folder] : []),
    },
    match: { ...(definition.match ?? {}) },
    action,
    include: {
      subject: definition.include?.subject ?? true,
      from: definition.include?.from ?? true,
      receivedAt: definition.include?.receivedAt ?? true,
      body: definition.include?.body ?? true,
      attachments: normalizedAttachments,
    },
  };

  validateRule(normalized);
  return normalized;
}

export function validateRule(rule: NormalizedRule): void {
  if (!rule.id.trim()) throw new Error("Rule id is required");
  if (!rule.name.trim()) throw new Error("Rule name is required");
  const regex = rule.match?.subjectRegex ?? rule.match?.regex;
  if (regex) {
    try {
      new RegExp(regex, "iu");
    } catch (error) {
      throw new Error(`Invalid subject regular expression: ${regex}`, { cause: error });
    }
  }
  if (rule.action.sessionStrategy === "pinned-session" && !rule.action.pinnedSessionId) {
    throw new Error("pinned-session requires pinnedSessionId (legacy sessionId is also accepted)");
  }
  if (rule.action.kind === "ai-review-reply" && rule.policy?.reply === "forbidden") {
    throw new Error("ai-review-reply cannot use a forbidden reply policy");
  }
}

export function matchesRule(ruleInput: RuleDefinition | NormalizedRule, mail: StoredMail): boolean {
  const rule = normalizeRule(ruleInput as RuleDefinition, ruleInput.id ?? "__match__");
  if (rule.source?.mailbox && rule.source.mailbox !== mail.mailboxId) return false;
  const folders = rule.source?.folders ?? [];
  if (folders.length > 0 && !folders.some((folder) => normalizeFolder(folder) === normalizeFolder(mail.folder))) return false;
  const match = rule.match ?? {};
  if (match.unreadOnly && !mail.unread) return false;
  if (match.fromContains) {
    const haystack = normalizeEmail(`${mail.fromName} ${mail.fromAddress}`);
    if (!haystack.includes(normalizeEmail(match.fromContains))) return false;
  }
  if (match.subjectContains && !mail.subject.toLocaleLowerCase().includes(match.subjectContains.toLocaleLowerCase())) {
    return false;
  }
  const regex = match.subjectRegex ?? match.regex;
  if (regex && !new RegExp(regex, "iu").test(mail.subject)) return false;
  return true;
}

export function saveRule(database: DatabaseSync, definition: RuleDefinition, id?: string): StoredRule {
  return withTransaction(database, () => {
    const normalized = normalizeRule(definition, id);
    const existing = database.prepare("SELECT * FROM rules WHERE id = ?").get(normalized.id) as Row | undefined;
    const timestamp = nowIso();
    const version = existing ? Number(existing.current_version) + 1 : 1;
    const versionId = newId("rulev");
    const storedDefinition: RuleDefinition = { ...normalized, id: normalized.id, enabled: normalized.enabled };
    const json = stableStringify(storedDefinition);

    if (existing) {
      database.prepare(
        "UPDATE rules SET name = ?, enabled = ?, current_version = ?, updated_at = ? WHERE id = ?",
      ).run(normalized.name, normalized.enabled ? 1 : 0, version, timestamp, normalized.id);
    } else {
      database.prepare(
        "INSERT INTO rules(id, name, enabled, current_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(normalized.id, normalized.name, normalized.enabled ? 1 : 0, version, timestamp, timestamp);
    }
    database.prepare(
      "INSERT INTO rule_versions(id, rule_id, version, definition_json, definition_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(versionId, normalized.id, version, json, sha256(json), timestamp);
    appendAudit(database, "api", undefined, existing ? "rule.updated" : "rule.created", "rule", normalized.id, {
      version,
      enabled: normalized.enabled,
    });
    return getRule(database, normalized.id)!;
  });
}

export function getRule(database: DatabaseSync, id: string): StoredRule | undefined {
  const row = database.prepare(
    `SELECT r.*, rv.id AS version_id, rv.definition_json
       FROM rules r
       JOIN rule_versions rv ON rv.rule_id = r.id AND rv.version = r.current_version
      WHERE r.id = ?`,
  ).get(id) as Row | undefined;
  return row ? mapRule(row) : undefined;
}

export function listRules(database: DatabaseSync, enabled?: boolean): StoredRule[] {
  const sql = `SELECT r.*, rv.id AS version_id, rv.definition_json
                 FROM rules r
                 JOIN rule_versions rv ON rv.rule_id = r.id AND rv.version = r.current_version
                ${enabled === undefined ? "" : "WHERE r.enabled = ?"}
                ORDER BY r.updated_at DESC`;
  const rows = (enabled === undefined
    ? database.prepare(sql).all()
    : database.prepare(sql).all(enabled ? 1 : 0)) as Row[];
  return rows.map(mapRule);
}

export function listRuleVersions(database: DatabaseSync, ruleId: string): JsonObject[] {
  return (database.prepare("SELECT * FROM rule_versions WHERE rule_id = ? ORDER BY version DESC").all(ruleId) as Row[])
    .map((row) => ({
      id: String(row.id),
      ruleId: String(row.rule_id),
      version: Number(row.version),
      definition: parseJson<JsonObject>(row.definition_json, {}),
      definitionHash: String(row.definition_hash),
      createdAt: String(row.created_at),
    }));
}

export function setRuleEnabled(database: DatabaseSync, id: string, enabled: boolean): StoredRule {
  const rule = getRule(database, id);
  if (!rule) throw new Error(`Rule not found: ${id}`);
  const next: RuleDefinition = { ...rule.definition, enabled };
  return saveRule(database, next, id);
}

export function upsertMail(database: DatabaseSync, input: MailInput): StoredMail {
  const timestamp = nowIso();
  const receivedAt = input.receivedAt ? new Date(input.receivedAt).toISOString() : timestamp;
  const body = input.body ?? "";
  const attachments = input.attachments ?? [];
  const raw = input.raw ?? {};
  const existing = database.prepare(
    "SELECT id, created_at FROM mail_items WHERE mailbox_id = ? AND provider_message_id = ?",
  ).get(input.mailboxId, input.providerMessageId) as Row | undefined;
  const id = existing ? String(existing.id) : (input.id ?? newId("mail"));
  const values = [
    input.conversationId ?? null,
    input.storeId ?? null,
    input.entryId ?? null,
    input.folder ?? "",
    input.subject ?? "",
    input.fromName ?? "",
    input.fromAddress ?? "",
    receivedAt,
    input.unread === false ? 0 : 1,
    body,
    sha256(body),
    JSON.stringify(attachments),
    JSON.stringify(raw),
    timestamp,
  ] as const;
  if (existing) {
    database.prepare(
      `UPDATE mail_items
          SET conversation_id = ?, store_id = ?, entry_id = ?, folder = ?, subject = ?, from_name = ?,
              from_address = ?, received_at = ?, unread = ?, body_text = ?, body_hash = ?, attachments_json = ?,
              raw_json = ?, updated_at = ?
        WHERE id = ?`,
    ).run(...values, id);
  } else {
    database.prepare(
      `INSERT INTO mail_items(
         id, mailbox_id, provider_message_id, conversation_id, store_id, entry_id, folder, subject,
         from_name, from_address, received_at, unread, body_text, body_hash, attachments_json, raw_json,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.mailboxId, input.providerMessageId, ...values.slice(0, -1), timestamp, timestamp);
  }
  return getMail(database, id)!;
}

export function getMail(database: DatabaseSync, id: string): StoredMail | undefined {
  const row = database.prepare("SELECT * FROM mail_items WHERE id = ?").get(id) as Row | undefined;
  return row ? mapMail(row) : undefined;
}

export function listMails(
  database: DatabaseSync,
  options: {
    query?: string;
    folder?: string;
    mailboxId?: string;
    fromContains?: string;
    subjectContains?: string;
    unreadOnly?: boolean;
    limit?: number;
  } = {},
): StoredMail[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (options.query) {
    clauses.push("(subject LIKE ? OR from_address LIKE ? OR from_name LIKE ? OR body_text LIKE ?)");
    const query = `%${options.query.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
    params.push(query, query, query, query);
  }
  if (options.folder) {
    clauses.push("folder = ?");
    params.push(options.folder);
  }
  if (options.mailboxId) {
    clauses.push("mailbox_id = ?");
    params.push(options.mailboxId);
  }
  if (options.fromContains) {
    clauses.push("(from_address LIKE ? OR from_name LIKE ?)");
    const value = `%${options.fromContains}%`;
    params.push(value, value);
  }
  if (options.subjectContains) {
    clauses.push("subject LIKE ?");
    params.push(`%${options.subjectContains}%`);
  }
  if (options.unreadOnly) clauses.push("unread = 1");
  params.push(Math.max(1, Math.min(500, options.limit ?? 50)));
  const rows = database.prepare(
    `SELECT * FROM mail_items ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY received_at DESC LIMIT ?`,
  ).all(...params) as Row[];
  return rows.map(mapMail);
}

export function ingestMailEvent(database: DatabaseSync, event: MailEventInput): IngestEventResult {
  return withTransaction(database, () => {
    const mail = upsertMail(database, event.mail);
    const id = newId("event");
    const occurredAt = event.occurredAt ? new Date(event.occurredAt).toISOString() : nowIso();
    const insert = database.prepare(
      `INSERT OR IGNORE INTO mail_events(
         id, connector_id, event_id, event_type, mail_id, provider_message_id, received_at, payload_json, duplicate, processed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    ).run(
      id,
      event.connectorId,
      event.eventId,
      event.eventType ?? "mail.received",
      mail.id,
      mail.providerMessageId,
      occurredAt,
      JSON.stringify(event.payload ?? {}),
      nowIso(),
    );
    const duplicate = insert.changes === 0;
    if (event.checkpoint !== undefined) {
      updateConnectorCheckpoint(database, event.connectorId, event.checkpoint, "connected", {});
    }
    const runs: WorkflowRun[] = [];
    for (const rule of listRules(database, true)) {
      const normalized = normalizeRule(rule.definition, rule.id);
      if (!matchesRule(normalized, mail)) continue;
      if (mail.entryId && hasLegacyProcessedReceipt(database, rule.id, mail.entryId)) continue;
      if (isRateLimited(database, normalized)) continue;
      const result = createRuleRun(database, mail, rule, duplicate ? "queued" : "queued");
      if (result.created) runs.push(result.run);
    }
    appendAudit(database, "connector", event.connectorId, duplicate ? "mail.duplicate" : "mail.received", "mail", mail.id, {
      eventId: event.eventId,
      runs: runs.map((run) => run.id),
    });
    return { eventId: event.eventId, mail, duplicate, runs };
  });
}

function hasLegacyProcessedReceipt(database: DatabaseSync, ruleId: string, entryId: string): boolean {
  return Boolean(database.prepare(
    `SELECT 1 FROM legacy_mappings
      WHERE source_kind = 'win-console.processed' AND legacy_id = ? AND target_kind = 'workflow_receipt'`,
  ).get(`${ruleId}:${entryId}`));
}

export function createRuleRun(
  database: DatabaseSync,
  mail: StoredMail,
  rule: StoredRule,
  status: RunStatus = "queued",
): CreateRunResult {
  const normalized = normalizeRule(rule.definition, rule.id);
  const key = runIdempotencyKey(mail, rule.id, rule.version, normalized.action.kind);
  return insertRun(database, {
    key,
    mailId: mail.id,
    ruleId: rule.id,
    ruleVersionId: rule.versionId,
    actionKind: normalized.action.kind,
    status,
    source: status === "baseline" ? "baseline" : "automatic",
    input: { rule: normalized as unknown as JsonObject },
  });
}

export function createManualRun(
  database: DatabaseSync,
  mailId: string,
  input: JsonObject,
  requestId = newId("manual"),
): CreateRunResult {
  const mail = getMail(database, mailId);
  if (!mail) throw new Error(`Mail not found: ${mailId}`);
  const actionValue = asString(input.action) || asString(input.kind) || "trigger-session";
  const actionKind = normalizeActionKind(actionValue);
  const key = sha256(`${mail.mailboxId}\n${mail.providerMessageId}\nmanual\n${requestId}\n${actionKind}`);
  const definition: RuleDefinition = {
    id: `manual-${requestId}`,
    name: "Manual dispatch",
    enabled: true,
    action: {
      kind: actionKind,
      workspace: asString(input.workspace),
      sessionStrategy: normalizeSessionStrategy(asString(input.sessionStrategy) || "per-message"),
      pinnedSessionId: asString(input.pinnedSessionId) || undefined,
      prompt: asString(input.prompt) || "处理这封邮件。",
      permissionProfile: asString(input.permissionProfile) || "mail-untrusted",
      model: input.model as RuleActionDefinition["model"],
      agent: asString(input.agent) || undefined,
      replyMode: asString(input.replyMode) === "replyAll" ? "replyAll" : "reply",
    },
    include: isRecord(input.include) ? input.include : undefined,
  };
  const normalized = normalizeRule(definition, definition.id);
  return insertRun(database, {
    key,
    mailId,
    actionKind,
    status: "queued",
    source: "manual",
    input: { rule: normalized as unknown as JsonObject, requestId },
  });
}

export function scanRule(
  database: DatabaseSync,
  ruleId: string,
  mode: "preview" | "baseline" | "force",
  limit = 500,
): ScanRuleResult {
  const rule = getRule(database, ruleId);
  if (!rule) throw new Error(`Rule not found: ${ruleId}`);
  const normalized = normalizeRule(rule.definition, rule.id);
  const mails = listMails(database, { limit }).filter((mail) => matchesRule(normalized, mail));
  if (mode === "preview") return { mode, matched: mails.length, created: 0, mails, runs: [] };
  const runs: WorkflowRun[] = [];
  for (const mail of mails) {
    const result = mode === "force"
      ? forceRuleRun(database, mail, rule)
      : createRuleRun(database, mail, rule, "baseline");
    if (result.created) runs.push(result.run);
  }
  appendAudit(database, "api", undefined, `rule.scan.${mode}`, "rule", ruleId, {
    matched: mails.length,
    created: runs.length,
  });
  return { mode, matched: mails.length, created: runs.length, mails, runs };
}

export function getRun(database: DatabaseSync, id: string): WorkflowRun | undefined {
  const row = database.prepare("SELECT * FROM workflow_runs WHERE id = ?").get(id) as Row | undefined;
  return row ? mapRun(row) : undefined;
}

export function listRuns(
  database: DatabaseSync,
  options: { status?: string; mailId?: string; limit?: number } = {},
): WorkflowRun[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.mailId) {
    clauses.push("mail_id = ?");
    params.push(options.mailId);
  }
  params.push(Math.max(1, Math.min(1_000, options.limit ?? 100)));
  return (database.prepare(
    `SELECT * FROM workflow_runs ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY created_at DESC LIMIT ?`,
  ).all(...params) as Row[]).map(mapRun);
}

export function updateRunStatus(
  database: DatabaseSync,
  id: string,
  status: RunStatus,
  patch: {
    result?: JsonObject;
    errorCode?: string | null;
    errorMessage?: string | null;
    nextAttemptAt?: string | null;
    incrementAttempt?: boolean;
  } = {},
): WorkflowRun {
  const current = getRun(database, id);
  if (!current) throw new Error(`Run not found: ${id}`);
  assertRunTransition(current.status, status);
  const timestamp = nowIso();
  const completed = ["succeeded", "sent", "rejected", "failed", "dead_letter", "cancelled"].includes(status)
    ? timestamp
    : null;
  database.prepare(
    `UPDATE workflow_runs
        SET status = ?, result_json = COALESCE(?, result_json), error_code = ?, error_message = ?,
            next_attempt_at = ?, attempt_count = attempt_count + ?, updated_at = ?,
            started_at = CASE WHEN started_at IS NULL AND ? IN ('dispatching','running') THEN ? ELSE started_at END,
            completed_at = COALESCE(?, completed_at)
      WHERE id = ?`,
  ).run(
    status,
    patch.result ? JSON.stringify(patch.result) : null,
    patch.errorCode ?? null,
    patch.errorMessage ?? null,
    patch.nextAttemptAt ?? null,
    patch.incrementAttempt ? 1 : 0,
    timestamp,
    status,
    timestamp,
    completed,
    id,
  );
  appendAudit(database, "worker", undefined, "run.status_changed", "run", id, {
    from: current.status,
    to: status,
    errorCode: patch.errorCode,
  });
  return getRun(database, id)!;
}

export function retryRun(database: DatabaseSync, id: string): WorkflowRun {
  const run = getRun(database, id);
  if (!run) throw new Error(`Run not found: ${id}`);
  if (!["failed", "dead_letter", "retry_wait"].includes(run.status)) {
    throw new Error(`Run ${id} cannot be retried from ${run.status}`);
  }
  database.prepare(
    "DELETE FROM opencode_sessions WHERE run_id = ? AND status IN ('failed', 'aborted', 'timed_out')",
  ).run(id);
  database.prepare(
    `UPDATE workflow_runs
        SET status = 'queued', next_attempt_at = NULL, error_code = NULL, error_message = NULL,
            lease_owner = NULL, lease_expires_at = NULL, completed_at = NULL, updated_at = ?
      WHERE id = ?`,
  ).run(nowIso(), id);
  return getRun(database, id)!;
}

export function cancelRun(database: DatabaseSync, id: string): WorkflowRun {
  return withTransaction(database, () => {
    const run = getRun(database, id);
    if (!run) throw new Error(`Run not found: ${id}`);
    if (run.status === "send_unknown") {
      throw new Error(`Run ${id} cannot be cancelled while the send result is unknown; reconcile it first`);
    }

    const timestamp = nowIso();
    const commands = database.prepare(
      "SELECT * FROM connector_commands WHERE status IN ('pending', 'leased') ORDER BY created_at",
    ).all() as Row[];
    const runCommands = commands.filter((row) => {
      const payload = parseJson<JsonObject>(row.payload_json, {});
      return asString(payload.runId) === id;
    });
    const leased = runCommands.find((row) => String(row.status) === "leased");
    if (leased) {
      throw new Error(
        `Run ${id} cannot be cancelled because connector command ${String(leased.id)} is already leased`,
      );
    }

    const updated = updateRunStatus(database, id, "cancelled");
    const cancelCommand = database.prepare(
      `UPDATE connector_commands
          SET status = 'cancelled', error_message = 'run cancelled before connector lease',
              lease_owner = NULL, lease_expires_at = NULL, completed_at = ?, updated_at = ?
        WHERE id = ? AND status = 'pending'`,
    );
    for (const command of runCommands) cancelCommand.run(timestamp, timestamp, String(command.id));

    database.prepare(
      `UPDATE approvals
          SET status = 'invalidated', decided_at = COALESCE(decided_at, ?),
              reason = COALESCE(reason, 'run cancelled')
        WHERE run_id = ? AND status IN ('pending', 'approved')`,
    ).run(timestamp, id);
    database.prepare(
      `UPDATE drafts SET status = 'cancelled', updated_at = ?
        WHERE run_id = ? AND status NOT IN ('sent', 'send_unknown')`,
    ).run(timestamp, id);
    database.prepare(
      `UPDATE outbox SET status = 'cancelled', last_error = 'run cancelled before connector lease', updated_at = ?
        WHERE status = 'pending' AND aggregate_id IN (SELECT id FROM drafts WHERE run_id = ?)`,
    ).run(timestamp, id);
    appendAudit(database, "user", undefined, "run.cancelled", "run", id, {
      cancelledConnectorCommands: runCommands.length,
    });
    return updated;
  });
}

export function createDraft(
  database: DatabaseSync,
  run: WorkflowRun,
  body: string,
  options: { subject?: string; replyMode?: "reply" | "replyAll" } = {},
): DraftRecord {
  const timestamp = nowIso();
  const draftId = newId("draft");
  const versionRow = database.prepare("SELECT COALESCE(MAX(version), 0) + 1 AS version FROM drafts WHERE run_id = ?").get(run.id) as Row;
  database.prepare(
    `INSERT INTO drafts(id, run_id, mail_id, reply_mode, subject, body_text, body_hash, version, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
  ).run(
    draftId,
    run.id,
    run.mailId,
    options.replyMode ?? "reply",
    options.subject ?? "",
    body,
    sha256(body),
    Number(versionRow.version),
    timestamp,
    timestamp,
  );
  appendAudit(database, "core", undefined, "draft.created", "draft", draftId, { runId: run.id });
  return getDraft(database, draftId)!;
}

export function requestSendApproval(database: DatabaseSync, draftId: string): ApprovalRecord {
  return withTransaction(database, () => {
    const draft = getDraft(database, draftId);
    if (!draft) throw new Error(`Draft not found: ${draftId}`);
    if (!draft.outlookLocator || !draft.outlookContentHash) {
      throw new Error(`Draft ${draftId} must be synchronized to Outlook before requesting send approval`);
    }
    if (["approved", "sending", "sent", "send_unknown"].includes(draft.status)) {
      throw new Error(`Draft ${draftId} cannot request another send approval from ${draft.status}`);
    }
    return createPendingApproval(database, draft);
  });
}

export function getDraft(database: DatabaseSync, id: string): DraftRecord | undefined {
  const row = database.prepare("SELECT * FROM drafts WHERE id = ?").get(id) as Row | undefined;
  return row ? mapDraft(row) : undefined;
}

export function reviseDraft(database: DatabaseSync, id: string, body: string): DraftRecord {
  return withTransaction(database, () => {
    const current = getDraft(database, id);
    if (!current) throw new Error(`Draft not found: ${id}`);
    if (["approved", "sending", "sent", "send_unknown"].includes(current.status)) {
      throw new Error(`Draft ${id} cannot be revised after approval`);
    }
    if (!current.outlookLocator || !current.outlookContentHash) {
      throw new Error(`Draft ${id} must finish Outlook synchronization before it can be revised`);
    }
    const latest = database.prepare("SELECT MAX(version) AS version FROM drafts WHERE run_id = ?").get(current.runId) as Row;
    if (Number(latest.version) !== current.version) throw new Error(`Draft ${id} is not the latest version`);
    const timestamp = nowIso();
    database.prepare("UPDATE approvals SET status = 'invalidated', decided_at = ?, reason = 'draft revised' WHERE draft_id = ? AND status = 'pending'")
      .run(timestamp, id);
    database.prepare(
      "UPDATE drafts SET body_text = ?, body_hash = ?, version = version + 1, status = 'syncing', updated_at = ? WHERE id = ?",
    ).run(body, sha256(body), timestamp, id);
    const updated = getDraft(database, id)!;
    enqueueConnectorCommand(database, "draft.update", {
      draftId: updated.id,
      runId: updated.runId,
      version: updated.version,
      locator: current.outlookLocator,
      expectedContentHash: current.outlookContentHash,
      subject: updated.subject,
      body: updated.body,
      replyMode: updated.replyMode,
      requestApprovalOnComplete: true,
    }, `draft-update:${id}:v${updated.version}`);
    appendAudit(database, "api", undefined, "draft.revised", "draft", id, { version: current.version + 1 });
    return updated;
  });
}

export function getApproval(database: DatabaseSync, id: string): ApprovalRecord | undefined {
  const row = database.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;
  return row ? mapApproval(row) : undefined;
}

export function listApprovals(database: DatabaseSync, status?: string, limit = 100): ApprovalRecord[] {
  const rows = (status
    ? database.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY requested_at DESC LIMIT ?").all(status, limit)
    : database.prepare("SELECT * FROM approvals ORDER BY requested_at DESC LIMIT ?").all(limit)) as Row[];
  return rows.map(mapApproval);
}

export function decideApproval(
  database: DatabaseSync,
  id: string,
  decision: "approved" | "rejected",
  actor = "local-user",
  reason?: string,
): ApprovalRecord {
  return withTransaction(database, () => {
    const approval = getApproval(database, id);
    if (!approval) throw new Error(`Approval not found: ${id}`);
    if (approval.status !== "pending") throw new Error(`Approval ${id} was already ${approval.status}`);
    const draft = getDraft(database, approval.draftId);
    if (!draft) throw new Error(`Draft not found: ${approval.draftId}`);
    if (draft.bodyHash !== approval.contentHash) throw new Error("Draft content changed; this approval is no longer valid");
    if (decision === "approved" && (!draft.outlookLocator || !draft.outlookContentHash)) {
      throw new Error("Draft is not synchronized to Outlook; approval cannot be consumed");
    }
    const timestamp = nowIso();
    database.prepare(
      "UPDATE approvals SET status = ?, decided_at = ?, decided_by = ?, reason = ? WHERE id = ? AND status = 'pending'",
    ).run(decision, timestamp, actor, reason ?? null, id);
    if (decision === "approved") {
      database.prepare("UPDATE drafts SET status = 'approved', updated_at = ? WHERE id = ?").run(timestamp, draft.id);
      updateRunStatus(database, approval.runId, "approved");
      database.prepare(
        `INSERT OR IGNORE INTO outbox(id, idempotency_key, kind, aggregate_id, payload_json, status, created_at, updated_at)
         VALUES (?, ?, 'draft.send', ?, ?, 'pending', ?, ?)`,
      ).run(newId("outbox"), `approval:${id}`, draft.id, JSON.stringify({ draftId: draft.id, runId: approval.runId, approvalId: id }), timestamp, timestamp);
      if (draft.outlookLocator) enqueueApprovedDraftSend(database, draft, id);
    } else {
      database.prepare("UPDATE drafts SET status = 'rejected', updated_at = ? WHERE id = ?").run(timestamp, draft.id);
      updateRunStatus(database, approval.runId, "rejected");
    }
    appendAudit(database, "user", actor, `approval.${decision}`, "approval", id, { draftId: draft.id, reason });
    return getApproval(database, id)!;
  });
}

export function enqueueConnectorCommand(
  database: DatabaseSync,
  kind: string,
  payload: JsonObject,
  idempotencyKey = sha256(`${kind}\n${stableStringify(payload)}`),
  connectorId?: string,
  availableAt?: string,
): string {
  const existing = database.prepare("SELECT id FROM connector_commands WHERE idempotency_key = ?").get(idempotencyKey) as Row | undefined;
  if (existing) return String(existing.id);
  const id = newId("command");
  const timestamp = nowIso();
  database.prepare(
    `INSERT INTO connector_commands(
       id, connector_id, idempotency_key, kind, payload_json, status, available_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
  ).run(id, connectorId ?? null, idempotencyKey, kind, JSON.stringify(payload), availableAt ?? timestamp, timestamp, timestamp);
  return id;
}

export function requestRunReconciliation(
  database: DatabaseSync,
  runId: string,
  resolution: ReconciliationResolution = "inspect",
  actor = "local-user",
  requestKey = newId("request"),
): JsonObject {
  return withTransaction(database, () => {
    const idempotencyKey = `reconcile:manual:${runId}:${resolution}:${sha256(requestKey)}`;
    const existing = database.prepare("SELECT * FROM connector_commands WHERE idempotency_key = ?").get(idempotencyKey) as Row | undefined;
    if (existing) return mapCommand(existing);
    const run = getRun(database, runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (run.status !== "send_unknown") {
      throw new Error(`Run ${runId} cannot reconcile from ${run.status}; only send_unknown is eligible`);
    }
    const draftRow = database.prepare(
      "SELECT * FROM drafts WHERE run_id = ? ORDER BY version DESC, updated_at DESC LIMIT 1",
    ).get(runId) as Row | undefined;
    if (!draftRow) throw new Error(`Draft not found for run: ${runId}`);
    const draft = mapDraft(draftRow);
    const payload: JsonObject = {
      draftId: draft.id,
      runId,
      mode: "manual",
      requestedBy: actor,
    };
    if (resolution !== "inspect") payload.resolution = resolution;
    const commandId = enqueueConnectorCommand(database, "reconcile", payload, idempotencyKey);
    appendAudit(database, "user", actor, "send.reconciliation_requested", "run", runId, {
      commandId,
      draftId: draft.id,
      resolution,
    });
    return mapCommand(database.prepare("SELECT * FROM connector_commands WHERE id = ?").get(commandId) as Row);
  });
}

export function getRunReconciliation(database: DatabaseSync, runId: string): JsonObject {
  const run = getRun(database, runId);
  if (!run) throw new Error(`Run not found: ${runId}`);
  const draftRow = database.prepare(
    "SELECT * FROM drafts WHERE run_id = ? ORDER BY version DESC, updated_at DESC LIMIT 1",
  ).get(runId) as Row | undefined;
  const rows = database.prepare(
    `SELECT * FROM connector_commands
      WHERE kind = 'reconcile' AND json_extract(payload_json, '$.runId') = ?
      ORDER BY created_at DESC LIMIT 100`,
  ).all(runId) as Row[];
  const commands = rows.map(mapCommand);
  return {
    runId,
    status: run.status,
    draftId: draftRow ? String(draftRow.id) : undefined,
    latest: commands[0],
    commands,
    automatic: {
      maximumAttempts: AUTOMATIC_RECONCILE_DELAYS_MS.length,
      delaysMs: [...AUTOMATIC_RECONCILE_DELAYS_MS],
    },
  };
}

export function leaseConnectorCommands(
  database: DatabaseSync,
  connectorId: string,
  owner: string,
  limit = 20,
  leaseMs = 30_000,
): JsonObject[] {
  return withTransaction(database, () => {
    const timestamp = nowIso();
    const expires = new Date(Date.now() + leaseMs).toISOString();
    database.prepare(
      `UPDATE connector_commands SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
    ).run(timestamp, timestamp);
    const rows = database.prepare(
      `SELECT * FROM connector_commands
        WHERE status = 'pending' AND (connector_id IS NULL OR connector_id = ?)
          AND COALESCE(available_at, created_at) <= ?
        ORDER BY COALESCE(available_at, created_at), created_at LIMIT ?`,
    ).all(connectorId, timestamp, limit) as Row[];
    const update = database.prepare(
      "UPDATE connector_commands SET status = 'leased', connector_id = ?, lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
    );
    const cancel = database.prepare(
      `UPDATE connector_commands
          SET status = 'cancelled', error_message = ?, completed_at = ?, updated_at = ?
        WHERE id = ? AND status = 'pending'`,
    );
    const leased = rows.filter((row) => {
      const authorization = authorizeConnectorCommandLease(database, row);
      if (!authorization.ok) {
        cancel.run(authorization.reason, timestamp, timestamp, String(row.id));
        appendAudit(database, "core", undefined, "connector.command.cancelled", "connector_command", String(row.id), {
          reason: authorization.reason,
        });
        return false;
      }
      return update.run(connectorId, owner, expires, timestamp, String(row.id)).changes === 1;
    });
    for (const row of leased) {
      if (String(row.kind) !== "draft.send") continue;
      const payload = parseJson<JsonObject>(row.payload_json, {});
      const runId = asString(payload.runId);
      const draftId = asString(payload.draftId);
      const run = runId ? getRun(database, runId) : undefined;
      if (run?.status === "approved") updateRunStatus(database, run.id, "sending");
      if (draftId) database.prepare("UPDATE drafts SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'approved'")
        .run(timestamp, draftId);
    }
    return leased.map((row) => mapCommand({ ...row, lease_owner: owner, lease_expires_at: expires, status: "leased" }));
  });
}

export function completeConnectorCommand(
  database: DatabaseSync,
  id: string,
  owner: string,
  result: JsonObject,
  error?: string,
): JsonObject {
  return withTransaction(database, () => {
    const row = database.prepare("SELECT * FROM connector_commands WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new Error(`Connector command not found: ${id}`);
    if (row.lease_owner !== owner) throw new Error("Connector command lease owner does not match");
    if (["completed", "failed", "cancelled"].includes(String(row.status))) return mapCommand(row);
    const kind = String(row.kind);
    const payload = parseJson<JsonObject>(row.payload_json, {});
    const locator = isRecord(result.locator) ? result.locator : undefined;
    const returnedHash = asString(result.contentHash);
    const returnedVersion = typeof result.version === "number" ? result.version : Number(result.version);
    const expectedVersion = typeof payload.version === "number" ? payload.version : Number(payload.version);
    const invalidDraftResult = ["draft.create", "draft.create-reply", "draft.update"].includes(kind) && !error
      ? !locator || !returnedHash || (kind === "draft.update" && (!Number.isSafeInteger(returnedVersion) || returnedVersion !== expectedVersion))
      : false;
    const completionError = error || (invalidDraftResult ? "Connector returned an incomplete or mismatched draft synchronization result" : undefined);
    const status = completionError ? "failed" : "completed";
    const timestamp = nowIso();
    database.prepare(
      `UPDATE connector_commands SET status = ?, result_json = ?, error_message = ?, completed_at = ?, updated_at = ?
        WHERE id = ?`,
    ).run(status, JSON.stringify(result), completionError ?? null, timestamp, timestamp, id);
    if (kind === "draft.create" || kind === "draft.create-reply" || kind === "draft.update") {
      const draftId = asString(payload.draftId);
      if (draftId && !completionError) {
        database.prepare(
          `UPDATE drafts SET outlook_draft_id = COALESCE(?, outlook_draft_id), outlook_locator_json = ?,
             outlook_content_hash = ?, status = 'draft', updated_at = ? WHERE id = ?`,
        ).run(
          asString(result.outlookDraftId) || null,
          locator ? JSON.stringify(locator) : null,
          returnedHash,
          timestamp,
          draftId,
        );
        const updatedDraft = getDraft(database, draftId);
        const currentRun = updatedDraft ? getRun(database, updatedDraft.runId) : undefined;
        if (currentRun?.status === "cancelled") {
          database.prepare("UPDATE drafts SET status = 'cancelled', updated_at = ? WHERE id = ?")
            .run(timestamp, draftId);
        } else if (updatedDraft && payload.requestApprovalOnComplete === true) {
          createPendingApproval(database, updatedDraft);
        }
        const approved = database.prepare(
          "SELECT id FROM approvals WHERE draft_id = ? AND status = 'approved' ORDER BY decided_at DESC LIMIT 1",
        ).get(draftId) as Row | undefined;
        if (approved && updatedDraft?.outlookLocator && currentRun && currentRun.status !== "cancelled") {
          enqueueApprovedDraftSend(database, updatedDraft, String(approved.id));
        }
      } else if (draftId) {
        const runId = asString(payload.runId);
        const run = runId ? getRun(database, runId) : undefined;
        database.prepare("UPDATE drafts SET status = ?, updated_at = ? WHERE id = ?")
          .run(run?.status === "cancelled" ? "cancelled" : "sync_failed", timestamp, draftId);
        if ((kind === "draft.create" || kind === "draft.create-reply") && run?.status === "running") {
          updateRunStatus(database, run.id, "failed", { errorCode: "OUTLOOK_DRAFT_SYNC_FAILED", errorMessage: completionError });
        }
      }
    }
    if (kind === "draft.send") {
      const runId = asString(payload.runId);
      const draftId = asString(payload.draftId);
      if (runId) convergeDraftSendRun(database, runId, !completionError, completionError, id, owner, timestamp);
      if (draftId) database.prepare("UPDATE drafts SET status = ?, outlook_draft_id = COALESCE(?, outlook_draft_id), updated_at = ? WHERE id = ?")
        .run(completionError ? "send_unknown" : "sent", asString(result.outlookDraftId) || null, timestamp, draftId);
      database.prepare("UPDATE outbox SET status = ?, last_error = ?, updated_at = ? WHERE idempotency_key = ?")
        .run(completionError ? "unknown" : "completed", completionError ?? null, timestamp, String(row.idempotency_key));
      if (completionError && draftId) {
        enqueueAutomaticReconciliation(database, draftId, runId, id, 1);
      }
    }
    if (kind === "reconcile") {
      const runId = asString(payload.runId);
      const draftId = asString(payload.draftId);
      const state = normalizeReconciliationState(result.state);
      const run = runId ? getRun(database, runId) : undefined;
      let converged = false;
      if (!completionError && state === "sent") {
        converged = settleReconciledSent(database, run, draftId, id, owner, timestamp);
      } else if (
        !completionError &&
        asString(payload.resolution) === "not-sent" &&
        result.resolved === true &&
        run?.status === "send_unknown" &&
        draftId &&
        ["draft", "not_sent", "not_found"].includes(state)
      ) {
        converged = recoverResolvedNotSent(database, {
          run,
          draftId,
          commandId: id,
          owner,
          state,
          result,
          timestamp,
        });
        if (converged) cancelPendingReconciliationCommands(database, draftId, id, timestamp);
      }
      if (!converged && runId) {
        appendAudit(database, "connector", owner, "send.reconciliation_unresolved", "run", runId, {
          state,
          error: completionError,
          result,
        });
      }
      if (!converged && asString(payload.mode) === "automatic" && run?.status === "send_unknown" && draftId) {
        const attempt = positiveInteger(payload.attempt, 1);
        const originCommandId = asString(payload.originCommandId) || id;
        if (attempt < AUTOMATIC_RECONCILE_DELAYS_MS.length) {
          enqueueAutomaticReconciliation(database, draftId, runId, originCommandId, attempt + 1);
        } else {
          appendAudit(database, "core", undefined, "send.reconciliation_exhausted", "run", runId, {
            draftId,
            attempts: attempt,
            lastState: state,
            lastError: completionError,
          });
        }
      }
    }
    appendAudit(database, "connector", owner, `connector.command.${status}`, "connector_command", id, { error: completionError });
    return mapCommand(database.prepare("SELECT * FROM connector_commands WHERE id = ?").get(id) as Row);
  });
}

export function updateConnectorCheckpoint(
  database: DatabaseSync,
  connectorId: string,
  checkpoint: string | undefined,
  status: string,
  details: JsonObject,
): void {
  const timestamp = nowIso();
  database.prepare(
    `INSERT INTO connector_checkpoints(connector_id, checkpoint, status, details_json, last_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(connector_id) DO UPDATE SET checkpoint = COALESCE(excluded.checkpoint, checkpoint),
       status = excluded.status, details_json = excluded.details_json, last_seen_at = excluded.last_seen_at,
       updated_at = excluded.updated_at`,
  ).run(connectorId, checkpoint ?? null, status, JSON.stringify(details), timestamp, timestamp);
}

export function appendAudit(
  database: DatabaseSync,
  actorType: string,
  actorId: string | undefined,
  action: string,
  aggregateType: string,
  aggregateId: string,
  details: JsonObject,
): void {
  database.prepare(
    `INSERT INTO audit_log(occurred_at, actor_type, actor_id, action, aggregate_type, aggregate_id, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(nowIso(), actorType, actorId ?? null, action, aggregateType, aggregateId, JSON.stringify(details));
}

export function runIdempotencyKey(
  mail: Pick<StoredMail, "mailboxId" | "providerMessageId">,
  ruleId: string,
  ruleVersion: number,
  actionKind: RuleActionKind,
): string {
  return sha256(`${mail.mailboxId}\n${mail.providerMessageId}\n${ruleId}\n${ruleVersion}\n${actionKind}`);
}

function insertRun(
  database: DatabaseSync,
  input: {
    key: string;
    mailId: string;
    ruleId?: string;
    ruleVersionId?: string;
    actionKind: RuleActionKind;
    status: RunStatus;
    source: string;
    input: JsonObject;
  },
): CreateRunResult {
  const existing = database.prepare("SELECT * FROM workflow_runs WHERE idempotency_key = ?").get(input.key) as Row | undefined;
  if (existing) return { run: mapRun(existing), created: false };
  const id = newId("run");
  const timestamp = nowIso();
  database.prepare(
    `INSERT INTO workflow_runs(
      id, idempotency_key, mail_id, rule_id, rule_version_id, action_kind, status, source, input_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.key,
    input.mailId,
    input.ruleId ?? null,
    input.ruleVersionId ?? null,
    input.actionKind,
    input.status,
    input.source,
    JSON.stringify(input.input),
    timestamp,
    timestamp,
  );
  appendAudit(database, "core", undefined, "run.created", "run", id, { status: input.status, source: input.source });
  return { run: getRun(database, id)!, created: true };
}

/**
 * A baseline receipt uses the same stable idempotency key as the eventual run.
 * A user-confirmed force scan therefore promotes that receipt instead of
 * creating a second row. The conditional UPDATE is the concurrency boundary:
 * exactly one caller can change baseline -> queued, and every later call sees
 * the already-promoted run without enqueueing it again.
 */
function forceRuleRun(database: DatabaseSync, mail: StoredMail, rule: StoredRule): CreateRunResult {
  const normalized = normalizeRule(rule.definition, rule.id);
  const key = runIdempotencyKey(mail, rule.id, rule.version, normalized.action.kind);
  return withTransaction(database, () => {
    const timestamp = nowIso();
    const promoted = database.prepare(
      `UPDATE workflow_runs
          SET status = 'queued', source = 'force', next_attempt_at = NULL,
              error_code = NULL, error_message = NULL, lease_owner = NULL, lease_expires_at = NULL,
              completed_at = NULL, updated_at = ?
        WHERE idempotency_key = ? AND status = 'baseline'`,
    ).run(timestamp, key);
    if (promoted.changes === 1) {
      const row = database.prepare("SELECT * FROM workflow_runs WHERE idempotency_key = ?").get(key) as Row;
      appendAudit(database, "api", undefined, "run.force_queued", "run", String(row.id), {
        ruleId: rule.id,
        mailId: mail.id,
      });
      return { run: mapRun(row), created: true };
    }

    const existing = database.prepare("SELECT * FROM workflow_runs WHERE idempotency_key = ?").get(key) as Row | undefined;
    if (existing) return { run: mapRun(existing), created: false };
    return insertRun(database, {
      key,
      mailId: mail.id,
      ruleId: rule.id,
      ruleVersionId: rule.versionId,
      actionKind: normalized.action.kind,
      status: "queued",
      source: "force",
      input: { rule: normalized as unknown as JsonObject },
    });
  });
}

function normalizeActionKind(value: string): RuleActionKind {
  if (["notify", "notification"].includes(value)) return "notify";
  if (["ai-review-reply", "opencode.reply", "review-reply"].includes(value)) return "ai-review-reply";
  if (["trigger-session", "opencode.session", "session", ""].includes(value)) return "trigger-session";
  throw new Error(`Unsupported rule action: ${value}`);
}

function normalizeSessionStrategy(value: string): "per-message" | "per-conversation" | "pinned-session" {
  if (["per-message", "new-session"].includes(value)) return "per-message";
  if (["per-conversation", "conversation"].includes(value)) return "per-conversation";
  if (["pinned-session", "fixed-session"].includes(value)) return "pinned-session";
  throw new Error(`Unsupported session strategy: ${value}`);
}

function isRateLimited(database: DatabaseSync, rule: NormalizedRule): boolean {
  const maximum = rule.limits?.maxRunsPerHour;
  if (!maximum || maximum <= 0) return false;
  const since = new Date(Date.now() - 3_600_000).toISOString();
  const row = database.prepare(
    "SELECT COUNT(*) AS count FROM workflow_runs WHERE rule_id = ? AND created_at >= ? AND status != 'baseline'",
  ).get(rule.id, since) as Row;
  return Number(row.count) >= maximum;
}

function mapRule(row: Row): StoredRule {
  const definition = parseJson<RuleDefinition>(row.definition_json, { name: String(row.name), action: "notify" });
  definition.id = String(row.id);
  definition.enabled = Boolean(row.enabled);
  return {
    id: String(row.id),
    name: String(row.name),
    enabled: Boolean(row.enabled),
    version: Number(row.current_version),
    versionId: String(row.version_id),
    definition,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapMail(row: Row): StoredMail {
  return {
    id: String(row.id),
    mailboxId: String(row.mailbox_id),
    providerMessageId: String(row.provider_message_id),
    conversationId: row.conversation_id ? String(row.conversation_id) : undefined,
    storeId: row.store_id ? String(row.store_id) : undefined,
    entryId: row.entry_id ? String(row.entry_id) : undefined,
    folder: String(row.folder),
    subject: String(row.subject),
    fromName: String(row.from_name),
    fromAddress: String(row.from_address),
    receivedAt: String(row.received_at),
    unread: Boolean(row.unread),
    body: String(row.body_text),
    attachments: parseJson(row.attachments_json, []),
    raw: parseJson(row.raw_json, {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapRun(row: Row): WorkflowRun {
  return {
    id: String(row.id),
    idempotencyKey: String(row.idempotency_key),
    mailId: String(row.mail_id),
    ruleId: row.rule_id ? String(row.rule_id) : undefined,
    ruleVersionId: row.rule_version_id ? String(row.rule_version_id) : undefined,
    actionKind: String(row.action_kind) as RuleActionKind,
    status: String(row.status) as RunStatus,
    source: String(row.source),
    input: parseJson(row.input_json, {}),
    result: row.result_json ? parseJson(row.result_json, {}) : undefined,
    errorCode: row.error_code ? String(row.error_code) : undefined,
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    attemptCount: Number(row.attempt_count),
    nextAttemptAt: row.next_attempt_at ? String(row.next_attempt_at) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    startedAt: row.started_at ? String(row.started_at) : undefined,
    completedAt: row.completed_at ? String(row.completed_at) : undefined,
  };
}

function mapDraft(row: Row): DraftRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    mailId: String(row.mail_id),
    replyMode: String(row.reply_mode) as "reply" | "replyAll",
    subject: String(row.subject),
    body: String(row.body_text),
    bodyHash: String(row.body_hash),
    version: Number(row.version),
    status: String(row.status),
    outlookDraftId: row.outlook_draft_id ? String(row.outlook_draft_id) : undefined,
    outlookLocator: row.outlook_locator_json ? parseJson(row.outlook_locator_json, {}) : undefined,
    outlookContentHash: row.outlook_content_hash ? String(row.outlook_content_hash) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function enqueueApprovedDraftSend(database: DatabaseSync, draft: DraftRecord, approvalId: string): string {
  const approvalToken = approvedDraftToken(approvalId, draft.bodyHash);
  return enqueueConnectorCommand(database, "draft.send", {
    draftId: draft.id,
    runId: draft.runId,
    approvalId,
    approvalToken,
    locator: draft.outlookLocator,
    expectedContentHash: draft.outlookContentHash,
  }, `approval:${approvalId}`);
}

function approvedDraftToken(approvalId: string, bodyHash: string): string {
  return sha256(`${approvalId}\n${bodyHash}\nmailflow-send-v1`);
}

function authorizeConnectorCommandLease(
  database: DatabaseSync,
  row: Row,
): { ok: true } | { ok: false; reason: string } {
  const payload = parseJson<JsonObject>(row.payload_json, {});
  const runId = asString(payload.runId);
  if (runId) {
    const run = getRun(database, runId);
    if (!run) return { ok: false, reason: `run ${runId} does not exist` };
    if (run.status === "cancelled") return { ok: false, reason: `run ${runId} is cancelled` };
  }
  if (String(row.kind) !== "draft.send") return { ok: true };

  const draftId = asString(payload.draftId);
  const approvalId = asString(payload.approvalId);
  if (!runId || !draftId || !approvalId) {
    return { ok: false, reason: "draft.send is missing runId, draftId, or approvalId" };
  }
  const run = getRun(database, runId);
  const draft = getDraft(database, draftId);
  const approval = getApproval(database, approvalId);
  if (!run || !["approved", "sending"].includes(run.status)) {
    return { ok: false, reason: `run ${runId} is not approved for sending` };
  }
  if (!draft || draft.runId !== runId || !["approved", "sending"].includes(draft.status)) {
    return { ok: false, reason: `draft ${draftId} is not approved for sending` };
  }
  if (
    !approval
    || approval.runId !== runId
    || approval.draftId !== draftId
    || approval.action !== "send_draft"
    || approval.status !== "approved"
    || approval.contentHash !== draft.bodyHash
  ) {
    return { ok: false, reason: `approval ${approvalId} is not valid for this draft` };
  }
  if (!draft.outlookLocator || !draft.outlookContentHash) {
    return { ok: false, reason: `draft ${draftId} is not synchronized to Outlook` };
  }
  if (
    asString(payload.expectedContentHash) !== draft.outlookContentHash
    || stableStringify(payload.locator) !== stableStringify(draft.outlookLocator)
    || asString(payload.approvalToken) !== approvedDraftToken(approvalId, draft.bodyHash)
  ) {
    return { ok: false, reason: `draft.send authorization snapshot no longer matches draft ${draftId}` };
  }
  return { ok: true };
}

function convergeDraftSendRun(
  database: DatabaseSync,
  runId: string,
  sent: boolean,
  error: string | undefined,
  commandId: string,
  owner: string,
  timestamp: string,
): WorkflowRun | undefined {
  const run = getRun(database, runId);
  if (!run) return undefined;
  if (!sent && run.status === "sent") {
    appendAudit(database, "connector", owner, "send.late_failure_ignored", "run", runId, {
      commandId,
      error,
    });
    return run;
  }
  const target: RunStatus = sent ? "sent" : "send_unknown";
  if (run.status === target) return run;

  // A connector completion is an external fact. It must remain committable even
  // for a database produced by an older release in which cancellation could
  // race an already-leased Outlook command.
  database.prepare(
    `UPDATE workflow_runs
        SET status = ?, error_code = ?, error_message = ?, next_attempt_at = NULL,
            lease_owner = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ?
      WHERE id = ?`,
  ).run(
    target,
    sent ? null : "OUTLOOK_SEND_UNKNOWN",
    sent ? null : error ?? "Outlook send result is unknown",
    timestamp,
    sent ? timestamp : null,
    runId,
  );
  appendAudit(database, "connector", owner, "run.status_changed", "run", runId, {
    from: run.status,
    to: target,
    commandId,
    lateCompletion: !["approved", "sending", "send_unknown", "awaiting_approval"].includes(run.status),
  });
  return getRun(database, runId);
}

function enqueueAutomaticReconciliation(
  database: DatabaseSync,
  draftId: string,
  runId: string,
  originCommandId: string,
  attempt: number,
): string | undefined {
  const delay = AUTOMATIC_RECONCILE_DELAYS_MS[attempt - 1];
  if (delay === undefined) return undefined;
  const availableAt = new Date(Date.now() + delay).toISOString();
  const commandId = enqueueConnectorCommand(database, "reconcile", {
    draftId,
    runId,
    mode: "automatic",
    attempt,
    originCommandId,
  }, `reconcile:auto:${draftId}:${originCommandId}:${attempt}`, undefined, availableAt);
  appendAudit(database, "core", undefined, "send.reconciliation_scheduled", "run", runId, {
    commandId,
    draftId,
    attempt,
    availableAt,
  });
  return commandId;
}

function recoverResolvedNotSent(
  database: DatabaseSync,
  input: {
    run: WorkflowRun;
    draftId: string;
    commandId: string;
    owner: string;
    state: string;
    result: JsonObject;
    timestamp: string;
  },
): boolean {
  const draft = getDraft(database, input.draftId);
  if (!draft || draft.runId !== input.run.id) return false;
  const locator = isRecord(input.result.locator) ? input.result.locator : undefined;
  const returnedHash = asString(input.result.contentHash);

  if (input.state === "draft") {
    const synchronizedLocator = locator ?? draft.outlookLocator;
    if (!synchronizedLocator || !draft.outlookContentHash) return false;
    database.prepare(
      `UPDATE approvals
          SET status = 'invalidated', decided_at = COALESCE(decided_at, ?),
              reason = 'superseded after reconciled not-sent outcome'
        WHERE draft_id = ? AND status IN ('pending', 'approved')`,
    ).run(input.timestamp, draft.id);
    database.prepare(
      `UPDATE drafts SET status = 'draft', outlook_locator_json = ?,
         outlook_content_hash = COALESCE(?, outlook_content_hash), updated_at = ? WHERE id = ?`,
    ).run(JSON.stringify(synchronizedLocator), returnedHash || null, input.timestamp, draft.id);
    const refreshed = getDraft(database, draft.id)!;
    const approval = createPendingApproval(database, refreshed);
    updateRunStatus(database, input.run.id, "awaiting_approval", {
      result: {
        reconciled: true,
        state: "not-sent",
        resolution: "not-sent",
        approvalId: approval.id,
      },
    });
    appendAudit(database, "connector", input.owner, "send.reconciled_not_sent", "run", input.run.id, {
      draftId: draft.id,
      commandId: input.commandId,
      approvalId: approval.id,
    });
    return true;
  }

  const mail = getMail(database, draft.mailId);
  if (!mail?.entryId) return false;
  database.prepare(
    `UPDATE approvals
        SET status = 'invalidated', decided_at = COALESCE(decided_at, ?),
            reason = 'superseded after reconciled not-sent outcome'
      WHERE draft_id = ? AND status IN ('pending', 'approved')`,
  ).run(input.timestamp, draft.id);
  database.prepare(
    `UPDATE drafts SET version = version + 1, status = 'syncing', outlook_draft_id = NULL,
       outlook_locator_json = NULL, outlook_content_hash = NULL, updated_at = ? WHERE id = ?`,
  ).run(input.timestamp, draft.id);
  const recreated = getDraft(database, draft.id)!;
  const sourceLocator: JsonObject = { entryId: mail.entryId };
  if (mail.storeId) sourceLocator.storeId = mail.storeId;
  if (mail.folder) sourceLocator.folderPath = mail.folder;
  const createCommandId = enqueueConnectorCommand(database, "draft.create", {
    draftId: recreated.id,
    runId: recreated.runId,
    mailId: recreated.mailId,
    version: recreated.version,
    subject: recreated.subject,
    body: recreated.body,
    replyMode: recreated.replyMode,
    replyAll: recreated.replyMode === "replyAll",
    locator: sourceLocator,
    contentHash: recreated.bodyHash,
    requestApprovalOnComplete: true,
    reconciliationCommandId: input.commandId,
  }, `reconcile-draft-create:${recreated.id}:${input.commandId}`);
  appendAudit(database, "connector", input.owner, "send.reconciled_not_sent", "run", input.run.id, {
    draftId: recreated.id,
    commandId: input.commandId,
    createCommandId,
    pendingApprovalAfterSync: true,
  });
  return true;
}

function cancelPendingReconciliationCommands(
  database: DatabaseSync,
  draftId: string,
  excludeCommandId: string,
  timestamp: string,
): void {
  const rows = database.prepare(
    "SELECT id, payload_json FROM connector_commands WHERE kind = 'reconcile' AND status = 'pending' AND id <> ?",
  ).all(excludeCommandId) as Row[];
  const cancel = database.prepare(
    `UPDATE connector_commands SET status = 'cancelled', error_message = 'superseded by a resolved reconciliation',
       completed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
  );
  for (const row of rows) {
    const payload = parseJson<JsonObject>(row.payload_json, {});
    if (asString(payload.draftId) === draftId) cancel.run(timestamp, timestamp, String(row.id));
  }
}

function settleReconciledSent(
  database: DatabaseSync,
  run: WorkflowRun | undefined,
  draftId: string,
  commandId: string,
  owner: string,
  timestamp: string,
): boolean {
  if (!run || !draftId) return false;
  if (!["send_unknown", "awaiting_approval", "approved", "sending", "rejected", "cancelled", "sent"].includes(run.status)) return false;
  database.prepare(
    `UPDATE approvals SET status = 'invalidated', decided_at = COALESCE(decided_at, ?),
       reason = 'superseded by reconciled sent outcome'
     WHERE draft_id = ? AND status = 'pending'`,
  ).run(timestamp, draftId);
  cancelPendingDraftSendCommands(database, draftId, timestamp);
  if (run.status !== "sent") convergeDraftSendRun(database, run.id, true, undefined, commandId, owner, timestamp);
  database.prepare("UPDATE drafts SET status = 'sent', updated_at = ? WHERE id = ?").run(timestamp, draftId);
  cancelPendingReconciliationCommands(database, draftId, commandId, timestamp);
  appendAudit(database, "connector", owner, "send.reconciled_sent", "run", run.id, { draftId, commandId });
  return true;
}

function cancelPendingDraftSendCommands(database: DatabaseSync, draftId: string, timestamp: string): void {
  const rows = database.prepare(
    "SELECT id, payload_json FROM connector_commands WHERE kind = 'draft.send' AND status = 'pending'",
  ).all() as Row[];
  const cancel = database.prepare(
    `UPDATE connector_commands SET status = 'cancelled', error_message = 'superseded by a reconciled sent outcome',
       completed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
  );
  for (const row of rows) {
    const payload = parseJson<JsonObject>(row.payload_json, {});
    if (asString(payload.draftId) === draftId) cancel.run(timestamp, timestamp, String(row.id));
  }
}

function normalizeReconciliationState(value: unknown): string {
  return asString(value).trim().toLocaleLowerCase().replaceAll("-", "_");
}

function positiveInteger(value: unknown, fallback: number): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function createPendingApproval(database: DatabaseSync, draft: DraftRecord): ApprovalRecord {
  if (!draft.outlookLocator || !draft.outlookContentHash) {
    throw new Error(`Draft ${draft.id} must be synchronized to Outlook before requesting send approval`);
  }
  const existing = database.prepare(
    "SELECT * FROM approvals WHERE draft_id = ? AND status = 'pending' ORDER BY requested_at DESC LIMIT 1",
  ).get(draft.id) as Row | undefined;
  if (existing) return mapApproval(existing);
  const run = getRun(database, draft.runId);
  if (!run) throw new Error(`Run not found: ${draft.runId}`);
  if (!["running", "succeeded", "awaiting_approval", "send_unknown"].includes(run.status)) {
    throw new Error(`Run ${run.id} cannot enter approval from ${run.status}`);
  }
  const timestamp = nowIso();
  const approvalId = newId("approval");
  database.prepare(
    `INSERT INTO approvals(id, run_id, draft_id, action, status, content_hash, requested_at)
     VALUES (?, ?, ?, 'send_draft', 'pending', ?, ?)`,
  ).run(approvalId, run.id, draft.id, draft.bodyHash, timestamp);
  database.prepare("UPDATE drafts SET status = 'awaiting_approval', updated_at = ? WHERE id = ?")
    .run(timestamp, draft.id);
  if (run.status === "running" || run.status === "succeeded" || run.status === "send_unknown") {
    updateRunStatus(database, run.id, "awaiting_approval");
  }
  appendAudit(database, "core", undefined, "approval.created", "approval", approvalId, { draftId: draft.id, runId: run.id });
  return getApproval(database, approvalId)!;
}

function mapApproval(row: Row): ApprovalRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    draftId: String(row.draft_id),
    action: String(row.action),
    status: String(row.status) as ApprovalRecord["status"],
    contentHash: String(row.content_hash),
    requestedAt: String(row.requested_at),
    decidedAt: row.decided_at ? String(row.decided_at) : undefined,
    decidedBy: row.decided_by ? String(row.decided_by) : undefined,
    reason: row.reason ? String(row.reason) : undefined,
  };
}

function mapCommand(row: Row): JsonObject {
  return {
    id: String(row.id),
    connectorId: row.connector_id ? String(row.connector_id) : undefined,
    kind: String(row.kind),
    payload: parseJson(row.payload_json, {}),
    status: String(row.status),
    leaseOwner: row.lease_owner ? String(row.lease_owner) : undefined,
    leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : undefined,
    result: row.result_json ? parseJson(row.result_json, {}) : undefined,
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    availableAt: row.available_at ? String(row.available_at) : String(row.created_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function normalizeFolder(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "").toLocaleLowerCase();
}

function assertRunTransition(from: RunStatus, to: RunStatus): void {
  if (from === to) return;
  const allowed: Partial<Record<RunStatus, RunStatus[]>> = {
    queued: ["dispatching", "retry_wait", "cancelled"],
    dispatching: ["running", "succeeded", "retry_wait", "failed", "dead_letter", "cancelled"],
    running: ["succeeded", "awaiting_approval", "retry_wait", "failed", "dead_letter", "cancelled"],
    retry_wait: ["dispatching", "queued", "dead_letter", "cancelled"],
    awaiting_approval: ["approved", "sent", "rejected", "cancelled"],
    approved: ["sending", "sent", "send_unknown", "cancelled"],
    sending: ["sent", "send_unknown"],
    send_unknown: ["awaiting_approval", "sent", "failed"],
    succeeded: ["awaiting_approval"],
    failed: ["queued"],
    dead_letter: ["queued"],
    cancelled: [],
    rejected: ["sent"],
  };
  if (!(allowed[from] ?? []).includes(to)) throw new Error(`Invalid run transition: ${from} -> ${to}`);
}
