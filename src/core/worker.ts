import type { DatabaseSync } from "node:sqlite";
import { buildPromptEnvelope } from "./prompt.js";
import {
  appendAudit,
  createDraft,
  enqueueConnectorCommand,
  getDraft,
  getMail,
  getRun,
  normalizeRule,
  updateRunStatus,
} from "./repository.js";
import type {
  DomainEvent,
  JsonObject,
  NormalizedRule,
  OpenCodeAdapterLike,
  OpenCodeMessage,
  RuleDefinition,
  StoredMail,
  WorkflowRun,
} from "./types.js";
import { asString, computeBackoffMs, errorInfo, isRecord, newId, nowIso, stableStringify } from "./util.js";

type Row = Record<string, unknown>;

export interface DurableWorkerOptions {
  database: DatabaseSync;
  openCode: OpenCodeAdapterLike;
  defaultWorkspace?: string;
  maxAttempts?: number;
  batchSize?: number;
  backoffBaseMs?: number;
  dispatchLeaseMs?: number;
  runningTimeoutMs?: number;
  workerId?: string;
  onEvent?: (event: DomainEvent) => void;
}

export class DurableWorker {
  readonly database: DatabaseSync;
  readonly openCode: OpenCodeAdapterLike;
  readonly defaultWorkspace: string;
  readonly maxAttempts: number;
  readonly batchSize: number;
  readonly backoffBaseMs: number;
  readonly dispatchLeaseMs: number;
  readonly runningTimeoutMs: number;
  readonly workerId: string;
  readonly onEvent?: (event: DomainEvent) => void;
  private activeTick?: Promise<void>;

  constructor(options: DurableWorkerOptions) {
    this.database = options.database;
    this.openCode = options.openCode;
    this.defaultWorkspace = options.defaultWorkspace ?? "";
    this.maxAttempts = options.maxAttempts ?? 5;
    this.batchSize = options.batchSize ?? 10;
    this.backoffBaseMs = options.backoffBaseMs ?? 1_000;
    this.dispatchLeaseMs = Math.max(1_000, options.dispatchLeaseMs ?? 120_000);
    this.runningTimeoutMs = Math.max(1_000, options.runningTimeoutMs ?? 30 * 60_000);
    this.workerId = options.workerId ?? newId("worker");
    this.onEvent = options.onEvent;
  }

  tick(): Promise<void> {
    if (this.activeTick) return this.activeTick;
    this.activeTick = this.performTick().finally(() => {
      this.activeTick = undefined;
    });
    return this.activeTick;
  }

  private async performTick(): Promise<void> {
    const now = nowIso();
    this.recoverExpiredDispatches(now);
    const ready = this.database.prepare(
      `SELECT id FROM workflow_runs
        WHERE status = 'queued' OR (status = 'retry_wait' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
        ORDER BY created_at LIMIT ?`,
    ).all(now, this.batchSize) as Row[];
    for (const row of ready) await this.dispatch(String(row.id));

    const running = this.database.prepare(
      "SELECT id FROM workflow_runs WHERE status = 'running' ORDER BY updated_at LIMIT ?",
    ).all(this.batchSize) as Row[];
    for (const row of running) await this.poll(String(row.id));
    await this.expireTimedOutRuns(nowIso());
  }

  private async dispatch(runId: string): Promise<void> {
    let run = getRun(this.database, runId);
    if (!run || !["queued", "retry_wait"].includes(run.status)) return;
    const initialMail = getMail(this.database, run.mailId);
    if (!initialMail) throw new Error(`Mail not found: ${run.mailId}`);
    const initialRule = ruleFromRun(run);
    const conversationBlocker = this.findConversationBlocker(initialRule, run, initialMail);
    if (conversationBlocker) {
      this.deferForSharedSession(run, `conversation_run:${conversationBlocker.id}`);
      return;
    }
    const reusableSessionId = this.findReusableSessionId(initialRule, run, initialMail);
    if (reusableSessionId && this.isSessionBusy(reusableSessionId, run.id)) {
      this.deferForSharedSession(run, `opencode_session:${reusableSessionId}`);
      return;
    }
    const claimed = this.claimForDispatch(run);
    if (!claimed) return;
    run = claimed;
    const attemptId = newId("attempt");
    this.database.prepare(
      "INSERT INTO run_attempts(id, run_id, attempt, status, started_at) VALUES (?, ?, ?, 'dispatching', ?)",
    ).run(attemptId, run.id, run.attemptCount, nowIso());
    this.emit("run.status_changed", { runId: run.id, status: "dispatching" });

    try {
      if (run.actionKind === "notify") {
        const mail = getMail(this.database, run.mailId);
        const payload = {
          runId: run.id,
          mailId: run.mailId,
          title: mail?.subject ?? "Mailflow notification",
        };
        const timestamp = nowIso();
        this.database.prepare(
          `INSERT OR IGNORE INTO outbox(id, idempotency_key, kind, aggregate_id, payload_json, status, created_at, updated_at)
           VALUES (?, ?, 'notify', ?, ?, 'published', ?, ?)`,
        ).run(newId("outbox"), `notify:${run.id}`, run.id, JSON.stringify(payload), timestamp, timestamp);
        run = updateRunStatus(this.database, run.id, "succeeded", { result: { notificationQueued: true } });
        this.clearRunLease(run.id);
        this.finishAttempt(attemptId, "succeeded", { notificationQueued: true });
        this.emit("notification.created", payload);
        this.emit("run.status_changed", { runId: run.id, status: run.status });
        return;
      }

      const mail = initialMail;
      const rule = initialRule;
      const envelope = buildPromptEnvelope(rule, mail, { runId: run.id });
      let session = this.getSessionForRun(run.id);
      if (!session) {
        const sessionId = await this.resolveSession(rule, run, mail, mail.subject);
        const timestamp = nowIso();
        this.database.prepare(
          `INSERT INTO opencode_sessions(
             id, run_id, session_id, strategy, stable_marker, status, prompt_hash, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'created', ?, ?, ?)`,
        ).run(newId("ocsession"), run.id, sessionId, rule.action.sessionStrategy, `mailflow-run:${run.id}`, envelope.hash, timestamp, timestamp);
        session = this.getSessionForRun(run.id)!;
        this.emit("opencode.session_created", { runId: run.id, sessionId });
      }

      if (!session.prompt_sent_at) {
        if (run.attemptCount > 1 && this.openCode.getMessages) {
          const existingMessages = await this.openCode.getMessages(String(session.session_id));
          const recovered = existingMessages.find((message) => message.text.includes(runId));
          if (recovered) {
            const timestamp = nowIso();
            this.database.prepare(
              `UPDATE opencode_sessions SET message_id = COALESCE(?, message_id), status = 'running',
                 prompt_sent_at = ?, updated_at = ? WHERE run_id = ?`,
            ).run(recovered.id ?? null, timestamp, timestamp, run.id);
            session = this.getSessionForRun(run.id)!;
          }
        }
      }

      if (!session.prompt_sent_at) {
        const existingMessages = this.openCode.getMessages
          ? await this.openCode.getMessages(String(session.session_id))
          : [];
        const responseBaselineCount = existingMessages.filter(isAssistantMessage).length;
        this.database.prepare(
          "UPDATE opencode_sessions SET response_baseline_count = ?, updated_at = ? WHERE run_id = ?",
        ).run(responseBaselineCount, nowIso(), run.id);
        const response = await this.openCode.promptAsync({
          sessionId: String(session.session_id),
          text: envelope.text,
          directory: rule.action.workspace || this.defaultWorkspace,
          model: rule.action.model,
          agent: rule.action.agent,
          permissionProfile: rule.action.permissionProfile,
        });
        if (!response.accepted) throw new Error("OpenCode rejected the asynchronous prompt");
        const timestamp = nowIso();
        this.database.prepare(
          `UPDATE opencode_sessions SET message_id = ?, status = 'running', prompt_sent_at = ?, updated_at = ? WHERE run_id = ?`,
        ).run(response.messageId ?? null, timestamp, timestamp, run.id);
      }

      run = updateRunStatus(this.database, run.id, "running", {
        result: { sessionId: String(session.session_id), promptHash: envelope.hash, bodyTruncated: envelope.truncated },
      });
      this.setRunLease(run.id, this.runningTimeoutMs);
      this.finishAttempt(attemptId, "accepted", { sessionId: String(session.session_id) });
      this.emit("run.status_changed", { runId: run.id, status: run.status, sessionId: String(session.session_id) });
    } catch (error) {
      this.finishAttempt(attemptId, "failed", undefined, error);
      this.failOrRetry(run.id, error);
    }
  }

  private async poll(runId: string): Promise<void> {
    const run = getRun(this.database, runId);
    if (!run || run.status !== "running") return;
    const session = this.getSessionForRun(run.id);
    if (!session || !session.prompt_sent_at) return;
    try {
      const status = await this.openCode.getStatus(String(session.session_id));
      this.database.prepare(
        "UPDATE opencode_sessions SET status = ?, last_checked_at = ?, updated_at = ? WHERE run_id = ?",
      ).run(status.state, nowIso(), nowIso(), run.id);
      if (status.state === "busy" || status.state === "waiting" || status.state === "unknown") {
        this.emit("run.progress", { runId: run.id, opencodeStatus: status.state });
        return;
      }
      if (status.state === "failed") throw new Error(status.error || "OpenCode session failed");

      if (!this.openCode.getMessages) {
        this.emit("run.progress", { runId: run.id, opencodeStatus: status.state, reason: "message_boundary_unavailable" });
        return;
      }
      const messages = await this.openCode.getMessages(String(session.session_id));
      const responseText = latestAssistantTextAfter(messages, Number(session.response_baseline_count ?? 0));
      if (!responseText) {
        this.emit("run.progress", { runId: run.id, opencodeStatus: status.state, reason: "awaiting_new_assistant_message" });
        return;
      }

      if (run.actionKind === "ai-review-reply") {
        const mail = getMail(this.database, run.mailId);
        const rule = ruleFromRun(run);
        const existing = this.database.prepare("SELECT id FROM drafts WHERE run_id = ? ORDER BY version DESC LIMIT 1").get(run.id) as Row | undefined;
        const draft = existing
          ? getDraft(this.database, String(existing.id))!
          : createDraft(this.database, run, responseText, {
            subject: mail?.subject ? `Re: ${mail.subject.replace(/^Re:\s*/iu, "")}` : "",
            replyMode: rule.action.replyMode,
          });
        const commandId = enqueueConnectorCommand(this.database, "draft.create", {
          draftId: draft.id,
          runId: run.id,
          mailId: run.mailId,
          version: draft.version,
          subject: draft.subject,
          body: draft.body,
          replyMode: draft.replyMode,
          replyAll: draft.replyMode === "replyAll",
          locator: mail?.entryId ? { entryId: mail.entryId, storeId: mail.storeId, folderPath: mail.folder } : undefined,
          contentHash: draft.bodyHash,
          requestApprovalOnComplete: true,
        }, `draft-create:${draft.id}:v${draft.version}`);
        this.emit("draft.sync_queued", { runId: run.id, draftId: draft.id, commandId });
      } else {
        const updated = updateRunStatus(this.database, run.id, "succeeded", {
          result: { ...(run.result ?? {}), sessionId: String(session.session_id) },
        });
        this.clearRunLease(updated.id);
        this.emit("run.status_changed", { runId: updated.id, status: updated.status });
      }
    } catch (error) {
      this.failOrRetry(run.id, error);
    }
  }

  private async resolveSession(
    rule: NormalizedRule,
    run: WorkflowRun,
    mail: StoredMail,
    subject: string,
  ): Promise<string> {
    const existing = this.findReusableSessionId(rule, run, mail);
    if (existing) return existing;
    const created = await this.openCode.createSession({
      directory: rule.action.workspace || this.defaultWorkspace,
      title: `[Mailflow ${run.id}] ${subject}`.slice(0, 180),
    });
    return created.sessionId;
  }

  private findReusableSessionId(
    rule: NormalizedRule,
    run: WorkflowRun,
    mail: StoredMail,
  ): string | undefined {
    if (rule.action.sessionStrategy === "pinned-session") return rule.action.pinnedSessionId!;
    if (rule.action.sessionStrategy !== "per-conversation" || !mail.conversationId) return undefined;
    const rows = this.database.prepare(
      `SELECT os.session_id, wr.id AS run_id
         FROM opencode_sessions os
         JOIN workflow_runs wr ON wr.id = os.run_id
         JOIN mail_items mi ON mi.id = wr.mail_id
        WHERE mi.mailbox_id = ? AND mi.conversation_id = ? AND wr.id != ?
          AND os.status NOT IN ('failed','aborted','timed_out')
          AND wr.status NOT IN ('failed','dead_letter','cancelled')
        ORDER BY os.created_at DESC LIMIT 100`,
    ).all(mail.mailboxId, mail.conversationId, run.id) as Row[];
    const expectedScope = sessionScope(rule, this.defaultWorkspace);
    for (const row of rows) {
      const candidateRun = getRun(this.database, String(row.run_id));
      if (!candidateRun) continue;
      try {
        if (sessionScope(ruleFromRun(candidateRun), this.defaultWorkspace) === expectedScope) {
          return String(row.session_id);
        }
      } catch {
        // A corrupt historical snapshot must not make a new mail run unusable.
      }
    }
    return undefined;
  }

  private isSessionBusy(sessionId: string, runId: string): boolean {
    const row = this.database.prepare(
      `SELECT 1
         FROM opencode_sessions os
         JOIN workflow_runs wr ON wr.id = os.run_id
        WHERE os.session_id = ? AND wr.id != ?
          AND wr.status IN ('dispatching','running')
        LIMIT 1`,
    ).get(sessionId, runId);
    return row !== undefined;
  }

  /**
   * Serialize a conversation before its first OpenCode session row exists. All
   * workers observe the same oldest ready run, so their normal run CAS elects
   * one dispatcher while the remaining turns wait. An already-active turn is
   * always the blocker, even if historical timestamps are out of order.
   */
  private findConversationBlocker(
    rule: NormalizedRule,
    run: WorkflowRun,
    mail: StoredMail,
  ): WorkflowRun | undefined {
    if (rule.action.sessionStrategy !== "per-conversation" || !mail.conversationId) return undefined;
    const rows = this.database.prepare(
      `SELECT wr.id
         FROM workflow_runs wr
         JOIN mail_items mi ON mi.id = wr.mail_id
        WHERE mi.mailbox_id = ? AND mi.conversation_id = ? AND wr.id != ?
          AND wr.status IN ('queued','retry_wait','dispatching','running')
        ORDER BY
          CASE WHEN wr.status IN ('dispatching','running') THEN 0 ELSE 1 END,
          wr.created_at,
          wr.id`,
    ).all(mail.mailboxId, mail.conversationId, run.id) as Row[];
    const expectedScope = sessionScope(rule, this.defaultWorkspace);
    const compatible = rows.flatMap((row) => {
      const candidate = getRun(this.database, String(row.id));
      if (!candidate) return [];
      try {
        return sessionScope(ruleFromRun(candidate), this.defaultWorkspace) === expectedScope ? [candidate] : [];
      } catch {
        return [];
      }
    });
    const active = compatible.find((candidate) => ["dispatching", "running"].includes(candidate.status));
    if (active) return active;

    const currentOrder = `${run.createdAt}\u0000${run.id}`;
    return compatible.find((candidate) => `${candidate.createdAt}\u0000${candidate.id}` < currentOrder);
  }

  private deferForSharedSession(run: WorkflowRun, blocker: string): void {
    const nextAttemptAt = new Date(Date.now() + Math.max(1_000, this.backoffBaseMs)).toISOString();
    const deferred = updateRunStatus(this.database, run.id, "retry_wait", {
      errorCode: "OPENCODE_SESSION_BUSY",
      errorMessage: "The shared OpenCode session is processing an earlier Mailflow run",
      nextAttemptAt,
    });
    this.emit("run.progress", {
      runId: deferred.id,
      status: deferred.status,
      reason: "shared_session_busy",
      blocker,
      nextAttemptAt,
    });
  }

  private claimForDispatch(current: WorkflowRun): WorkflowRun | undefined {
    const timestamp = nowIso();
    const leaseExpiresAt = new Date(Date.now() + this.dispatchLeaseMs).toISOString();
    const claimed = this.database.prepare(
      `UPDATE workflow_runs
          SET status = 'dispatching', attempt_count = attempt_count + 1,
              lease_owner = ?, lease_expires_at = ?, next_attempt_at = NULL,
              error_code = NULL, error_message = NULL, completed_at = NULL,
              updated_at = ?, started_at = COALESCE(started_at, ?)
        WHERE id = ? AND status = ?`,
    ).run(this.workerId, leaseExpiresAt, timestamp, timestamp, current.id, current.status);
    if (claimed.changes !== 1) return undefined;
    appendAudit(this.database, "worker", this.workerId, "run.status_changed", "run", current.id, {
      from: current.status,
      to: "dispatching",
      leaseExpiresAt,
    });
    return getRun(this.database, current.id);
  }

  private recoverExpiredDispatches(now: string): void {
    const staleWithoutLease = new Date(Date.parse(now) - this.dispatchLeaseMs).toISOString();
    const rows = this.database.prepare(
      `SELECT id FROM workflow_runs
        WHERE status = 'dispatching'
          AND ((lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
            OR (lease_expires_at IS NULL AND updated_at <= ?))
        ORDER BY updated_at LIMIT ?`,
    ).all(now, staleWithoutLease, this.batchSize) as Row[];
    for (const row of rows) {
      const run = getRun(this.database, String(row.id));
      if (!run || run.status !== "dispatching") continue;
      const session = this.getSessionForRun(run.id);
      const promptWasRecorded = Boolean(session?.prompt_sent_at);
      this.database.prepare(
        `UPDATE run_attempts
            SET status = ?, completed_at = ?, error_code = 'WORKER_LEASE_EXPIRED',
                error_message = 'Worker lease expired before dispatch completed'
          WHERE run_id = ? AND completed_at IS NULL`,
      ).run(promptWasRecorded ? "recovered" : "lease_expired", now, run.id);

      if (promptWasRecorded) {
        const recovered = updateRunStatus(this.database, run.id, "running", {
          errorCode: null,
          errorMessage: null,
          nextAttemptAt: null,
        });
        this.setRunLease(recovered.id, this.runningTimeoutMs);
        this.emit("run.status_changed", { runId: recovered.id, status: recovered.status, recovered: true });
        continue;
      }

      if (run.attemptCount >= this.maxAttempts) {
        const failed = updateRunStatus(this.database, run.id, "dead_letter", {
          errorCode: "WORKER_LEASE_EXPIRED",
          errorMessage: "Worker lease expired before dispatch completed",
        });
        this.clearRunLease(failed.id);
        this.emit("run.status_changed", { runId: failed.id, status: failed.status, recovered: false });
        continue;
      }

      const deferred = updateRunStatus(this.database, run.id, "retry_wait", {
        errorCode: "WORKER_LEASE_EXPIRED",
        errorMessage: "Worker lease expired before dispatch completed; retrying with the stable run marker",
        nextAttemptAt: now,
      });
      this.clearRunLease(deferred.id);
      this.emit("run.status_changed", { runId: deferred.id, status: deferred.status, recovered: true });
    }
  }

  private async expireTimedOutRuns(now: string): Promise<void> {
    const staleWithoutLease = new Date(Date.parse(now) - this.runningTimeoutMs).toISOString();
    const rows = this.database.prepare(
      `SELECT id FROM workflow_runs
        WHERE status = 'running'
          AND ((lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
            OR (lease_expires_at IS NULL AND updated_at <= ?))
        ORDER BY updated_at LIMIT ?`,
    ).all(now, staleWithoutLease, this.batchSize) as Row[];
    for (const row of rows) {
      const run = getRun(this.database, String(row.id));
      if (!run || run.status !== "running") continue;
      const session = this.getSessionForRun(run.id);
      let abortError: string | undefined;
      if (session && this.openCode.abort) {
        try {
          await this.openCode.abort(String(session.session_id));
        } catch (error) {
          abortError = errorInfo(error).message;
        }
      }
      if (session) {
        this.database.prepare(
          "UPDATE opencode_sessions SET status = 'timed_out', updated_at = ? WHERE run_id = ?",
        ).run(nowIso(), run.id);
      }
      const timedOut = updateRunStatus(this.database, run.id, "dead_letter", {
        errorCode: "OPENCODE_RUN_TIMEOUT",
        errorMessage: abortError
          ? `OpenCode run exceeded its time limit; abort could not be confirmed: ${abortError}`
          : "OpenCode run exceeded its time limit and was stopped",
      });
      this.clearRunLease(timedOut.id);
      appendAudit(this.database, "worker", this.workerId, "run.timed_out", "run", run.id, {
        sessionId: session ? String(session.session_id) : undefined,
        abortConfirmed: abortError === undefined,
      });
      this.emit("run.status_changed", { runId: timedOut.id, status: timedOut.status, timedOut: true });
    }
  }

  private setRunLease(runId: string, durationMs: number): void {
    const timestamp = nowIso();
    const expiresAt = new Date(Date.now() + durationMs).toISOString();
    this.database.prepare(
      "UPDATE workflow_runs SET lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?",
    ).run(this.workerId, expiresAt, timestamp, runId);
  }

  private clearRunLease(runId: string): void {
    this.database.prepare(
      "UPDATE workflow_runs SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ?",
    ).run(runId);
  }

  private failOrRetry(runId: string, error: unknown): void {
    const run = getRun(this.database, runId);
    if (!run || !["dispatching", "running"].includes(run.status)) return;
    const info = errorInfo(error);
    if (run.attemptCount >= this.maxAttempts) {
      const updated = updateRunStatus(this.database, run.id, "dead_letter", {
        errorCode: info.code,
        errorMessage: info.message,
      });
      this.database.prepare(
        "UPDATE opencode_sessions SET status = 'failed', updated_at = ? WHERE run_id = ?",
      ).run(nowIso(), run.id);
      this.clearRunLease(updated.id);
      this.emit("run.status_changed", { runId: updated.id, status: updated.status, error: info.message });
      return;
    }
    const nextAttemptAt = new Date(Date.now() + computeBackoffMs(run.attemptCount, this.backoffBaseMs)).toISOString();
    const updated = updateRunStatus(this.database, run.id, "retry_wait", {
      errorCode: info.code,
      errorMessage: info.message,
      nextAttemptAt,
    });
    this.clearRunLease(updated.id);
    this.emit("run.status_changed", { runId: updated.id, status: updated.status, nextAttemptAt, error: info.message });
  }

  private getSessionForRun(runId: string): Row | undefined {
    return this.database.prepare("SELECT * FROM opencode_sessions WHERE run_id = ?").get(runId) as Row | undefined;
  }

  private finishAttempt(attemptId: string, status: string, response?: JsonObject, error?: unknown): void {
    const info = error === undefined ? undefined : errorInfo(error);
    this.database.prepare(
      `UPDATE run_attempts SET status = ?, completed_at = ?, error_code = ?, error_message = ?, response_json = ? WHERE id = ?`,
    ).run(status, nowIso(), info?.code ?? null, info?.message ?? null, response ? JSON.stringify(response) : null, attemptId);
  }

  private emit(type: string, data: JsonObject): void {
    this.onEvent?.({ type, at: nowIso(), data });
  }
}

function ruleFromRun(run: WorkflowRun): NormalizedRule {
  const candidate = run.input.rule;
  if (!isRecord(candidate)) throw new Error(`Run ${run.id} has no rule snapshot`);
  return normalizeRule(candidate as unknown as RuleDefinition, asString(candidate.id) || run.ruleId || `run-${run.id}`);
}

function isAssistantMessage(message: OpenCodeMessage): boolean {
  return message.role === "assistant";
}

function latestAssistantTextAfter(messages: OpenCodeMessage[], baselineCount: number): string {
  const assistant = messages.filter(isAssistantMessage).slice(Math.max(0, baselineCount));
  return assistant.filter((message) => message.text.trim()).at(-1)?.text.trim() ?? "";
}

function sessionScope(rule: NormalizedRule, defaultWorkspace: string): string {
  return stableStringify({
    ruleId: rule.id,
    workspace: rule.action.workspace || defaultWorkspace,
    agent: rule.action.agent ?? "",
    actionKind: rule.action.kind,
    model: rule.action.model ?? null,
    permissionProfile: rule.action.permissionProfile,
  });
}
