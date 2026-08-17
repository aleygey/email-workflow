import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cancelRun,
  createDraft,
  createManualRun,
  completeConnectorCommand,
  decideApproval,
  enqueueConnectorCommand,
  getApproval,
  getDraft,
  getRun,
  getRunReconciliation,
  ingestMailEvent,
  leaseConnectorCommands,
  listApprovals,
  listRuns,
  matchesRule,
  normalizeRule,
  openMailflowDatabase,
  requestSendApproval,
  requestRunReconciliation,
  reviseDraft,
  saveRule,
  scanRule,
  setRuleEnabled,
  updateRunStatus,
  upsertMail,
  type MailflowDatabase,
} from "../../src/core/index.js";

function database() {
  return openMailflowDatabase({ path: ":memory:" });
}

function approvedSendCommand(db: MailflowDatabase, suffix: string) {
  const mail = upsertMail(db, {
    mailboxId: "work",
    providerMessageId: `reconcile-${suffix}`,
    entryId: `source-entry-${suffix}`,
    storeId: "store",
    folder: "Inbox",
    subject: "Question",
  });
  let run = createManualRun(db, mail.id, { action: "ai-review-reply", prompt: "draft" }).run;
  run = updateRunStatus(db, run.id, "dispatching", { incrementAttempt: true });
  run = updateRunStatus(db, run.id, "running");
  const draft = createDraft(db, run, `answer-${suffix}`);
  enqueueConnectorCommand(db, "draft.create", {
    draftId: draft.id,
    runId: run.id,
    version: draft.version,
  }, `reconcile-create:${suffix}`);
  const create = leaseConnectorCommands(db, "outlook", "outlook", 1)[0]!;
  completeConnectorCommand(db, String(create.id), "outlook", {
    draftId: draft.id,
    version: draft.version,
    locator: { entryId: `draft-entry-${suffix}`, storeId: "store" },
    contentHash: `outlook-${suffix}`,
  });
  const approval = requestSendApproval(db, draft.id);
  decideApproval(db, approval.id, "approved", "tester");
  const send = leaseConnectorCommands(db, "outlook", "outlook", 1)[0]!;
  assert.equal(send.kind, "draft.send");
  return { mail, run, draft, approval, send };
}

describe("Mailflow repository and rule engine", () => {
  it("applies every required migration", () => {
    const db = database();
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map((row) => row.name);
    for (const table of [
      "rules",
      "rule_versions",
      "mail_events",
      "mail_items",
      "workflow_runs",
      "run_attempts",
      "opencode_sessions",
      "drafts",
      "approvals",
      "outbox",
      "audit_log",
      "connector_checkpoints",
      "legacy_mappings",
      "settings",
      "connector_commands",
    ]) assert.ok(names.includes(table), `${table} was not migrated`);
    db.close();
  });

  it("matches sender, Chinese subject regex, unread, mailbox, and folder", () => {
    const rule = normalizeRule({
      id: "bugs",
      name: "中文 Bug",
      enabled: true,
      source: { mailbox: "work", folders: ["Inbox/Bugs"] },
      match: { fromContains: "BUGS@example.com", subjectRegex: "^【故障】", unreadOnly: true },
      action: "trigger-session",
    });
    const mail = {
      id: "m",
      mailboxId: "work",
      providerMessageId: "p",
      folder: "inbox\\bugs",
      subject: "【故障】登录超时",
      fromName: "机器人",
      fromAddress: "bugs@example.com",
      receivedAt: new Date().toISOString(),
      unread: true,
      body: "详情",
      attachments: [],
      raw: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    assert.equal(matchesRule(rule, mail), true);
    assert.equal(matchesRule(rule, { ...mail, unread: false }), false);
    assert.throws(() => normalizeRule({ name: "bad", match: { subjectRegex: "[" }, action: "notify" }), /Invalid subject/);
  });

  it("deduplicates repeated connector events and repeated mail delivery", () => {
    const db = database();
    saveRule(db, {
      id: "rule-dedupe",
      name: "Dedupe",
      enabled: true,
      match: { subjectContains: "Bug" },
      action: "trigger-session",
    });
    const base = {
      connectorId: "outlook",
      eventId: "evt-1",
      mail: { mailboxId: "work", providerMessageId: "message-1", subject: "Bug 42" },
    };
    const first = ingestMailEvent(db, base);
    const exactDuplicate = ingestMailEvent(db, base);
    const rescan = ingestMailEvent(db, { ...base, eventId: "evt-rescan" });
    assert.equal(first.runs.length, 1);
    assert.equal(exactDuplicate.duplicate, true);
    assert.equal(exactDuplicate.runs.length, 0);
    assert.equal(rescan.duplicate, false);
    assert.equal(rescan.runs.length, 0);
    assert.equal(listRuns(db).length, 1);
    db.close();
  });

  it("uses baseline receipts and force scan without losing historical mail", () => {
    const db = database();
    upsertMail(db, { mailboxId: "work", providerMessageId: "old", folder: "Inbox", subject: "Alert old" });
    saveRule(db, {
      id: "baseline-rule",
      name: "Baseline",
      enabled: false,
      source: { mailbox: "work", folders: ["Inbox"] },
      match: { subjectContains: "Alert" },
      action: "notify",
    });
    setRuleEnabled(db, "baseline-rule", true);
    const baseline = scanRule(db, "baseline-rule", "baseline");
    assert.equal(baseline.created, 1);
    assert.equal(baseline.runs[0]?.status, "baseline");
    const promoted = scanRule(db, "baseline-rule", "force");
    assert.equal(promoted.created, 1);
    assert.equal(promoted.runs[0]?.id, baseline.runs[0]?.id);
    assert.equal(promoted.runs[0]?.status, "queued");
    assert.equal(promoted.runs[0]?.source, "force");
    assert.equal(scanRule(db, "baseline-rule", "force").created, 0);

    upsertMail(db, { mailboxId: "work", providerMessageId: "new", folder: "Inbox", subject: "Alert new" });
    const forced = scanRule(db, "baseline-rule", "force");
    assert.equal(forced.created, 1);
    assert.equal(forced.runs[0]?.status, "queued");
    db.close();
  });

  it("invalidates approvals when drafts change and consumes approval only once", () => {
    const db = database();
    const mail = upsertMail(db, { mailboxId: "work", providerMessageId: "reply", subject: "Question" });
    let run = createManualRun(db, mail.id, { action: "ai-review-reply", prompt: "draft" }).run;
    run = updateRunStatus(db, run.id, "dispatching", { incrementAttempt: true });
    run = updateRunStatus(db, run.id, "running");
    const draft = createDraft(db, run, "answer v1");
    assert.throws(() => requestSendApproval(db, draft.id), /synchronized to Outlook/u);
    enqueueConnectorCommand(db, "draft.create", {
      draftId: draft.id,
      runId: run.id,
      version: draft.version,
    }, `test-create:${draft.id}`);
    const createCommand = leaseConnectorCommands(db, "outlook", "outlook", 1)[0]!;
    completeConnectorCommand(db, String(createCommand.id), "outlook", {
      draftId: draft.id,
      version: draft.version,
      locator: { entryId: "draft-entry", storeId: "store" },
      contentHash: "outlook-v1",
    });
    const approval = requestSendApproval(db, draft.id);
    const revised = reviseDraft(db, draft.id, "answer v2");
    assert.equal(revised.status, "syncing");
    assert.throws(() => decideApproval(db, approval.id, "approved", "tester"), /already invalidated/u);
    assert.equal(listApprovals(db, "pending").length, 0);
    const updateCommand = leaseConnectorCommands(db, "outlook", "outlook", 1)[0]!;
    assert.equal(updateCommand.kind, "draft.update");
    completeConnectorCommand(db, String(updateCommand.id), "outlook", {
      draftId: draft.id,
      version: revised.version,
      locator: { entryId: "draft-entry", storeId: "store" },
      contentHash: "outlook-v2",
    });
    const replacement = listApprovals(db, "pending")[0]!;
    assert.equal(replacement.contentHash, revised.bodyHash);
    const decided = decideApproval(db, replacement.id, "approved", "tester");
    assert.equal(decided.status, "approved");
    assert.throws(() => decideApproval(db, replacement.id, "approved", "tester"), /already approved/);
    db.close();
  });

  it("cancels an approved run and its pending send atomically, and lease revalidates authorization", () => {
    const db = database();
    const prepared = approvedSendCommand(db, "cancel-before-lease");
    db.prepare(
      "UPDATE connector_commands SET status = 'pending', connector_id = NULL, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?",
    ).run(String(prepared.send.id));
    db.prepare("UPDATE workflow_runs SET status = 'approved' WHERE id = ?").run(prepared.run.id);
    db.prepare("UPDATE drafts SET status = 'approved' WHERE id = ?").run(prepared.draft.id);

    const cancelled = cancelRun(db, prepared.run.id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(getApproval(db, prepared.approval.id)?.status, "invalidated");
    assert.equal(getDraft(db, prepared.draft.id)?.status, "cancelled");
    assert.equal(
      (db.prepare("SELECT status FROM connector_commands WHERE id = ?").get(String(prepared.send.id)) as { status: string }).status,
      "cancelled",
    );

    // Even a stale database row cannot bypass the lease-time run/approval checks.
    db.prepare("UPDATE connector_commands SET status = 'pending', completed_at = NULL WHERE id = ?")
      .run(String(prepared.send.id));
    assert.deepEqual(leaseConnectorCommands(db, "outlook", "outlook", 10), []);
    assert.equal(
      (db.prepare("SELECT status FROM connector_commands WHERE id = ?").get(String(prepared.send.id)) as { status: string }).status,
      "cancelled",
    );
    db.close();
  });

  it("refuses cancellation after a connector command is leased", () => {
    const db = database();
    const prepared = approvedSendCommand(db, "cancel-after-lease");
    assert.throws(() => cancelRun(db, prepared.run.id), /already leased/u);
    assert.equal(getRun(db, prepared.run.id)?.status, "sending");
    assert.equal(getApproval(db, prepared.approval.id)?.status, "approved");
    db.close();
  });

  it("commits a late successful send completion even for a legacy cancelled run", () => {
    const db = database();
    const prepared = approvedSendCommand(db, "late-after-cancel");
    db.prepare("UPDATE workflow_runs SET status = 'cancelled', completed_at = ? WHERE id = ?")
      .run(new Date().toISOString(), prepared.run.id);
    db.prepare("UPDATE drafts SET status = 'cancelled' WHERE id = ?").run(prepared.draft.id);

    const completed = completeConnectorCommand(db, String(prepared.send.id), "outlook", { state: "submitted" });
    assert.equal(completed.status, "completed");
    assert.equal(getRun(db, prepared.run.id)?.status, "sent");
    assert.equal(getDraft(db, prepared.draft.id)?.status, "sent");
    db.close();
  });

  it("does not create an approval for a late draft completion on a legacy cancelled run", () => {
    const db = database();
    const mail = upsertMail(db, {
      mailboxId: "work",
      providerMessageId: "late-draft-cancel",
      entryId: "source-entry",
      subject: "Question",
    });
    let run = createManualRun(db, mail.id, { action: "ai-review-reply", prompt: "draft" }).run;
    run = updateRunStatus(db, run.id, "dispatching", { incrementAttempt: true });
    run = updateRunStatus(db, run.id, "running");
    const draft = createDraft(db, run, "answer");
    enqueueConnectorCommand(db, "draft.create", {
      draftId: draft.id,
      runId: run.id,
      version: draft.version,
      requestApprovalOnComplete: true,
    }, "late-draft-cancel-command");
    const command = leaseConnectorCommands(db, "outlook", "outlook", 1)[0]!;
    db.prepare("UPDATE workflow_runs SET status = 'cancelled', completed_at = ? WHERE id = ?")
      .run(new Date().toISOString(), run.id);
    db.prepare("UPDATE drafts SET status = 'cancelled' WHERE id = ?").run(draft.id);

    const completed = completeConnectorCommand(db, String(command.id), "outlook", {
      version: draft.version,
      locator: { entryId: "created-draft", storeId: "store" },
      contentHash: "outlook-hash",
    });
    assert.equal(completed.status, "completed");
    assert.equal(getRun(db, run.id)?.status, "cancelled");
    assert.equal(getDraft(db, draft.id)?.status, "cancelled");
    assert.equal(listApprovals(db, "pending").length, 0);
    db.close();
  });

  it("uses bounded delayed automatic reconciliation without a hot loop", () => {
    const db = database();
    const prepared = approvedSendCommand(db, "bounded");
    completeConnectorCommand(db, String(prepared.send.id), "outlook", {}, "send_unknown: uncertain COM result");
    assert.equal(getRun(db, prepared.run.id)?.status, "send_unknown");

    const first = db.prepare(
      "SELECT * FROM connector_commands WHERE kind = 'reconcile' AND status = 'pending'",
    ).get() as Record<string, unknown>;
    assert.ok(Date.parse(String(first.available_at)) > Date.parse(String(first.created_at)));
    assert.equal(leaseConnectorCommands(db, "outlook", "outlook", 10).length, 0);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      db.prepare(
        "UPDATE connector_commands SET available_at = '2000-01-01T00:00:00.000Z' WHERE kind = 'reconcile' AND status = 'pending'",
      ).run();
      const command = leaseConnectorCommands(db, "outlook", "outlook", 1)[0]!;
      assert.equal(command.kind, "reconcile");
      assert.equal((command.payload as Record<string, unknown>).attempt, attempt);
      completeConnectorCommand(db, String(command.id), "outlook", { state: "draft", resolved: false });
    }

    const counts = db.prepare(
      "SELECT COUNT(*) AS total, SUM(status = 'pending') AS pending FROM connector_commands WHERE kind = 'reconcile'",
    ).get() as { total: number; pending: number };
    assert.equal(counts.total, 5);
    assert.equal(counts.pending, 0);
    assert.equal(getRun(db, prepared.run.id)?.status, "send_unknown");
    const exhausted = db.prepare(
      "SELECT COUNT(*) AS count FROM audit_log WHERE aggregate_id = ? AND action = 'send.reconciliation_exhausted'",
    ).get(prepared.run.id) as { count: number };
    assert.equal(exhausted.count, 1);
    db.close();
  });

  it("requires connector-resolved not-sent before issuing a fresh approval and never auto-resends", () => {
    const db = database();
    const prepared = approvedSendCommand(db, "not-sent");
    completeConnectorCommand(db, String(prepared.send.id), "outlook", {}, "send_unknown: uncertain COM result");

    const manual = requestRunReconciliation(db, prepared.run.id, "not-sent", "tester", "request-1");
    const duplicate = requestRunReconciliation(db, prepared.run.id, "not-sent", "tester", "request-1");
    assert.equal(duplicate.id, manual.id);
    const command = leaseConnectorCommands(db, "outlook", "outlook", 1)[0]!;
    assert.equal(command.id, manual.id);
    assert.equal((command.payload as Record<string, unknown>).resolution, "not-sent");

    completeConnectorCommand(db, String(command.id), "outlook", {
      state: "draft",
      resolved: true,
      locator: { entryId: "draft-entry-not-sent", storeId: "store" },
    });
    assert.equal(getRun(db, prepared.run.id)?.status, "awaiting_approval");
    const pending = listApprovals(db, "pending");
    assert.equal(pending.length, 1);
    assert.notEqual(pending[0]!.id, prepared.approval.id);
    assert.equal(getApproval(db, prepared.approval.id)?.status, "invalidated");
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM connector_commands WHERE kind = 'draft.send'").get() as { count: number }).count,
      1,
    );

    completeConnectorCommand(db, String(command.id), "outlook", {
      state: "draft",
      resolved: true,
      locator: { entryId: "draft-entry-not-sent", storeId: "store" },
    });
    assert.equal(listApprovals(db, "pending").length, 1);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM connector_commands WHERE kind = 'reconcile' AND status = 'pending'").get() as { count: number }).count,
      0,
    );

    decideApproval(db, pending[0]!.id, "approved", "tester");
    const freshSend = leaseConnectorCommands(db, "outlook", "outlook", 1)[0]!;
    assert.equal(freshSend.kind, "draft.send");
    assert.equal((freshSend.payload as Record<string, unknown>).approvalId, pending[0]!.id);
    assert.equal((getRunReconciliation(db, prepared.run.id).commands as unknown[]).length, 2);
    db.close();
  });

  it("lets a late sent observation override a recovered pending approval", () => {
    const db = database();
    const prepared = approvedSendCommand(db, "late-sent");
    completeConnectorCommand(db, String(prepared.send.id), "outlook", {}, "send_unknown: uncertain COM result");
    db.prepare(
      "UPDATE connector_commands SET available_at = '2000-01-01T00:00:00.000Z' WHERE kind = 'reconcile' AND status = 'pending'",
    ).run();
    const automatic = leaseConnectorCommands(db, "outlook", "outlook", 1)[0]!;
    assert.equal((automatic.payload as Record<string, unknown>).mode, "automatic");

    const manual = requestRunReconciliation(db, prepared.run.id, "not-sent", "tester", "late-not-sent");
    const manualLease = leaseConnectorCommands(db, "outlook", "outlook", 1)[0]!;
    assert.equal(manualLease.id, manual.id);
    completeConnectorCommand(db, String(manualLease.id), "outlook", {
      state: "draft",
      resolved: true,
      locator: { entryId: "draft-entry-late-sent", storeId: "store" },
    });
    assert.equal(getRun(db, prepared.run.id)?.status, "awaiting_approval");
    assert.equal(listApprovals(db, "pending").length, 1);

    completeConnectorCommand(db, String(automatic.id), "outlook", { state: "sent", resolved: true });
    assert.equal(getRun(db, prepared.run.id)?.status, "sent");
    assert.equal(listApprovals(db, "pending").length, 0);
    assert.equal(
      (db.prepare("SELECT status FROM drafts WHERE id = ?").get(prepared.draft.id) as { status: string }).status,
      "sent",
    );
    db.close();
  });
});
