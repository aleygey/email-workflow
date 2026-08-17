import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  completeConnectorCommand,
  createDraft,
  createManualRun,
  decideApproval,
  enqueueConnectorCommand,
  leaseConnectorCommands,
  openMailflowDatabase,
  requestSendApproval,
  type OpenCodeAdapterLike,
  updateRunStatus,
  upsertMail,
} from "../../src/core/index.js";
import { createMailflowServer } from "../../src/server/index.js";

const fakeOpenCode: OpenCodeAdapterLike = {
  async health() { return { ok: true, version: "fake" }; },
  async createSession() { return { sessionId: "fake-session" }; },
  async promptAsync() { return { accepted: true }; },
  async getStatus() { return { state: "idle" }; },
};
const API_TOKEN = "a".repeat(64);
const CONNECTOR_TOKEN = "c".repeat(64);

describe("Mailflow HTTP API", () => {
  it("supports auth, connector protocol, MCP routes, approvals, and idempotent legacy imports", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const service = createMailflowServer({
      host: "127.0.0.1",
      port: 0,
      database: db,
      apiToken: API_TOKEN,
      connectorToken: CONNECTOR_TOKEN,
      openCode: fakeOpenCode,
      workerEnabled: false,
    });
    const listening = await service.listen();
    const api = { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" };
    const connector = { authorization: `Bearer ${CONNECTOR_TOKEN}`, "content-type": "application/json" };
    try {
      assert.equal((await fetch(`${listening.url}/v1/health`)).status, 200);
      const uiResponse = await fetch(`${listening.url}/`);
      assert.equal(uiResponse.status, 200);
      assert.match(await uiResponse.text(), /Mailflow/u);
      assert.equal((await fetch(`${listening.url}/v1/rules`)).status, 401);
      assert.equal((await fetch(`${listening.url}/v1/rules`, {
        method: "POST",
        headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "text/plain" },
        body: JSON.stringify({ name: "Cross-origin injection", action: "notify" }),
      })).status, 415);

      const createRuleResponse = await fetch(`${listening.url}/v1/rules`, {
        method: "POST",
        headers: api,
        body: JSON.stringify({ id: "http-rule", name: "HTTP", enabled: true, match: { subjectContains: "Bug" }, action: "notify" }),
      });
      assert.equal(createRuleResponse.status, 201);

      const eventResponse = await fetch(`${listening.url}/v1/connector/outlook-1/events`, {
        method: "POST",
        headers: connector,
        body: JSON.stringify({
          connectorId: "outlook-1",
          events: [{
            eventId: "evt-contract",
            type: "mail.received",
            occurredAt: "2026-08-17T01:02:03Z",
            mail: {
              locator: { entryId: "entry-1", storeId: "store-1", folderPath: "\\Mailbox\\Inbox" },
              internetMessageId: "<bug@example.com>",
              conversationId: "conversation-1",
              subject: "Bug from connector",
              senderName: "Reporter",
              senderAddress: "reporter@example.com",
              receivedAt: "2026-08-17T01:02:00Z",
              unread: true,
              folderPath: "\\Mailbox\\Inbox",
              body: "Details",
              attachments: [{ index: 1, name: "log.txt", size: 5, mimeType: "text/plain" }],
            },
            checkpoint: { scope: "store|inbox", receivedAt: "2026-08-17T01:02:00Z" },
          }],
        }),
      });
      assert.equal(eventResponse.status, 202);
      assert.deepEqual((await eventResponse.json() as { acceptedEventIds: string[] }).acceptedEventIds, ["evt-contract"]);

      const heartbeat = await fetch(`${listening.url}/v1/connector/outlook-1/heartbeat`, {
        method: "POST",
        headers: connector,
        body: JSON.stringify({ connectorId: "outlook-1", status: "online" }),
      });
      assert.equal(heartbeat.status, 200);
      const connected = await (await fetch(`${listening.url}/v1/connections`, { headers: api })).json() as {
        outlook: { ok: boolean; status: string };
      };
      assert.equal(connected.outlook.ok, true);
      assert.equal(connected.outlook.status, "connected");

      const previewResponse = await fetch(`${listening.url}/v1/rules/preview`, {
        method: "POST",
        headers: api,
        body: JSON.stringify({ rule: { name: "Preview", match: { subjectContains: "connector" }, action: "notify" } }),
      });
      assert.equal(previewResponse.status, 200);
      assert.equal((await previewResponse.json() as { matchedCount: number }).matchedCount, 1);

      const mails = await (await fetch(`${listening.url}/v1/mails?subjectContains=connector`, { headers: api })).json() as {
        mails: Array<{ id: string }>;
      };
      assert.equal(mails.mails.length, 1);
      const mailId = mails.mails[0]!.id;
      upsertMail(db, {
        mailboxId: "outlook-1",
        providerMessageId: "thread-message-2",
        conversationId: "conversation-1",
        subject: "Bug follow-up",
      });
      const threaded = await (await fetch(`${listening.url}/v1/mails/${mailId}?thread=true`, { headers: api })).json() as {
        thread: Array<{ conversationId?: string }>;
      };
      assert.equal(threaded.thread.length, 2);
      assert.ok(threaded.thread.every((item) => item.conversationId === "conversation-1"));
      const attachments = await (await fetch(`${listening.url}/v1/mails/${mailId}/attachments`, { headers: api })).json() as {
        attachments: Array<{ id: string }>;
      };
      assert.equal(attachments.attachments.length, 1);

      const draftResponse = await fetch(`${listening.url}/v1/mails/${mailId}/reply-drafts`, {
        method: "POST",
        headers: api,
        body: JSON.stringify({ body: "A safe draft", replyMode: "reply" }),
      });
      assert.equal(draftResponse.status, 201);
      const draftBody = await draftResponse.json() as { draft: { id: string; version: number } };

      const leaseResponse = await fetch(`${listening.url}/v1/connector/outlook-1/commands/lease`, {
        method: "POST",
        headers: connector,
        body: JSON.stringify({ connectorId: "outlook-1", maxCommands: 10, leaseSeconds: 45 }),
      });
      const lease = await leaseResponse.json() as { commands: Array<{ commandId: string; type: string; arguments: Record<string, unknown> }> };
      const draftCommand = lease.commands.find((command) => command.type === "draft.create-reply");
      assert.ok(draftCommand);
      assert.equal((draftCommand.arguments.locator as { entryId: string }).entryId, "entry-1");

      const complete = await fetch(`${listening.url}/v1/connector/outlook-1/commands/${draftCommand.commandId}/complete`, {
        method: "POST",
        headers: connector,
        body: JSON.stringify({
          connectorId: "outlook-1",
          commandId: draftCommand.commandId,
          status: "succeeded",
          result: { draftId: draftBody.draft.id, contentHash: "outlook-hash", locator: { entryId: "draft-entry", storeId: "store-1" } },
          error: null,
          completedAt: new Date().toISOString(),
        }),
      });
      assert.equal(complete.status, 200);

      const requestSend = await fetch(`${listening.url}/v1/drafts/${draftBody.draft.id}/request-send`, {
        method: "POST",
        headers: api,
        body: JSON.stringify({ expectedVersion: draftBody.draft.version, reason: "review please" }),
      });
      assert.equal(requestSend.status, 201);
      const approvalId = ((await requestSend.json()) as { approval: { id: string } }).approval.id;
      const approve = await fetch(`${listening.url}/v1/approvals/${approvalId}/approve`, {
        method: "POST",
        headers: api,
        body: JSON.stringify({ actor: "tester", body: "A safer revised draft" }),
      });
      assert.equal(approve.status, 202);
      const syncing = await approve.json() as { status: string; draft: { version: number } };
      assert.equal(syncing.status, "syncing");
      assert.equal(syncing.draft.version, 2);

      const updateLease = await (await fetch(`${listening.url}/v1/connector/outlook-1/commands/lease`, {
        method: "POST",
        headers: connector,
        body: JSON.stringify({ connectorId: "outlook-1", maxCommands: 10, leaseSeconds: 45 }),
      })).json() as { commands: Array<{ commandId: string; type: string; arguments: Record<string, unknown> }> };
      const updateCommand = updateLease.commands.find((command) => command.type === "draft.update");
      assert.ok(updateCommand);
      assert.equal(updateCommand.arguments.expectedContentHash, "outlook-hash");
      assert.equal(updateCommand.arguments.body, "A safer revised draft");
      const updateComplete = await fetch(`${listening.url}/v1/connector/outlook-1/commands/${updateCommand.commandId}/complete`, {
        method: "POST",
        headers: connector,
        body: JSON.stringify({
          connectorId: "outlook-1",
          commandId: updateCommand.commandId,
          status: "succeeded",
          result: {
            draftId: draftBody.draft.id,
            version: 2,
            contentHash: "outlook-hash-v2",
            locator: { entryId: "draft-entry", storeId: "store-1" },
          },
          completedAt: new Date().toISOString(),
        }),
      });
      assert.equal(updateComplete.status, 200);
      const pendingApprovals = await (await fetch(`${listening.url}/v1/approvals?status=pending`, { headers: api })).json() as {
        approvals: Array<{ id: string; draftId: string }>;
      };
      const replacement = pendingApprovals.approvals.find((item) => item.draftId === draftBody.draft.id);
      assert.ok(replacement);
      const finalApprove = await fetch(`${listening.url}/v1/approvals/${replacement.id}/approve`, {
        method: "POST",
        headers: api,
        body: JSON.stringify({ actor: "tester" }),
      });
      assert.equal(finalApprove.status, 200);
      const sendLease = await (await fetch(`${listening.url}/v1/connector/outlook-1/commands/lease`, {
        method: "POST",
        headers: connector,
        body: JSON.stringify({ connectorId: "outlook-1", maxCommands: 10, leaseSeconds: 45 }),
      })).json() as { commands: Array<{ type: string; arguments: Record<string, unknown> }> };
      const sendCommand = sendLease.commands.find((command) => command.type === "draft.send");
      assert.ok(sendCommand);
      assert.equal(sendCommand.arguments.expectedContentHash, "outlook-hash-v2");

      const legacyBundle = { schema: "mailflow.legacy-import/v1", sourceHash: "hash", rules: [], receipts: [], queueItems: [], checkpoints: [], issues: [] };
      const firstImport = await fetch(`${listening.url}/v1/legacy/imports`, {
        method: "POST",
        headers: { ...api, "idempotency-key": "legacy-win-console:hash" },
        body: JSON.stringify(legacyBundle),
      });
      const secondImport = await fetch(`${listening.url}/v1/legacy/imports`, {
        method: "POST",
        headers: { ...api, "idempotency-key": "legacy-win-console:hash" },
        body: JSON.stringify(legacyBundle),
      });
      assert.equal(firstImport.status, 201);
      assert.equal((await secondImport.json() as { duplicate: boolean }).duplicate, true);

      const materializedBundle = {
        format: "mailflow.legacy-import/v1",
        sourceHash: "materialized-hash",
        rules: [{
          legacyId: "old-rule",
          newId: "imported-rule",
          definition: { id: "imported-rule", name: "Imported", enabled: false, action: "notify" },
          raw: {},
        }],
        receipts: [{ legacyRuleId: "old-rule", newRuleId: "imported-rule", legacyEntryId: "old-entry", dedupeKey: "receipt" }],
        queueItems: [{
          legacyQueueId: "old-queue",
          newId: "imported-run",
          status: "send_unknown",
          legacyStatus: "sending",
          legacyEntryId: "queue-entry",
          draft: "legacy body",
          automaticRetryAllowed: false,
          raw: { subject: "Legacy draft" },
        }],
        checkpoints: { outlook: { receivedAt: "2026-08-17T01:00:00Z" } },
        issues: [],
      };
      const materialized = await fetch(`${listening.url}/v1/legacy/imports`, {
        method: "POST",
        headers: { ...api, "idempotency-key": "legacy-win-console:materialized-hash" },
        body: JSON.stringify(materializedBundle),
      });
      const materializedResult = await materialized.json() as {
        staged: boolean;
        applied: { rules: number; receipts: number; queueItems: number; checkpoints: number };
      };
      assert.equal(materializedResult.staged, false);
      assert.deepEqual(materializedResult.applied, {
        rules: 1,
        receipts: 1,
        queueItems: 1,
        checkpoints: 1,
        skipped: 0,
        errors: [],
      });
      assert.equal((db.prepare("SELECT status FROM workflow_runs WHERE id = 'imported-run'").get() as { status: string }).status, "send_unknown");

      db.prepare("UPDATE connector_checkpoints SET last_seen_at = ? WHERE connector_id = 'outlook-1'").run("2000-01-01T00:00:00.000Z");
      const stale = await (await fetch(`${listening.url}/v1/connections`, { headers: api })).json() as {
        outlook: { ok: boolean; status: string };
      };
      assert.equal(stale.outlook.ok, false);
      assert.equal(stale.outlook.status, "stale");
    } finally {
      await service.close();
      db.close();
    }
  });

  it("offers authenticated inspect/sent/not-sent reconciliation and converges only after connector confirmation", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const mail = upsertMail(db, {
      mailboxId: "outlook-1",
      providerMessageId: "reconcile-api",
      entryId: "source-entry",
      storeId: "store-1",
      folder: "Inbox",
      subject: "Reconcile API",
    });
    let run = createManualRun(db, mail.id, { action: "ai-review-reply", prompt: "draft" }).run;
    run = updateRunStatus(db, run.id, "dispatching", { incrementAttempt: true });
    run = updateRunStatus(db, run.id, "running");
    const draft = createDraft(db, run, "safe body");
    enqueueConnectorCommand(db, "draft.create", { draftId: draft.id, runId: run.id, version: draft.version }, "server-reconcile-create");
    const create = leaseConnectorCommands(db, "outlook-1", "outlook-1", 1)[0]!;
    completeConnectorCommand(db, String(create.id), "outlook-1", {
      draftId: draft.id,
      version: draft.version,
      locator: { entryId: "draft-entry", storeId: "store-1" },
      contentHash: "outlook-hash",
    });
    const approval = requestSendApproval(db, draft.id);
    decideApproval(db, approval.id, "approved", "tester");
    const send = leaseConnectorCommands(db, "outlook-1", "outlook-1", 1)[0]!;
    completeConnectorCommand(db, String(send.id), "outlook-1", {}, "send_unknown: uncertain COM result");

    const service = createMailflowServer({
      host: "127.0.0.1",
      port: 0,
      database: db,
      apiToken: API_TOKEN,
      connectorToken: CONNECTOR_TOKEN,
      openCode: fakeOpenCode,
      workerEnabled: false,
    });
    const listening = await service.listen();
    const api = { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" };
    const connector = { authorization: `Bearer ${CONNECTOR_TOKEN}`, "content-type": "application/json" };
    try {
      const initial = await fetch(`${listening.url}/v1/runs/${run.id}/reconcile`, { headers: api });
      assert.equal(initial.status, 200);
      assert.equal((await initial.json() as { status: string }).status, "send_unknown");

      const invalid = await fetch(`${listening.url}/v1/runs/${run.id}/reconcile`, {
        method: "POST",
        headers: api,
        body: JSON.stringify({ resolution: "resend" }),
      });
      assert.equal(invalid.status, 400);

      const inspect = await fetch(`${listening.url}/v1/runs/${run.id}/reconcile`, {
        method: "POST",
        headers: { ...api, "idempotency-key": "inspect-request" },
        body: JSON.stringify({ resolution: "inspect", actor: "tester" }),
      });
      assert.equal(inspect.status, 202);
      const inspectBody = await inspect.json() as { command: { id: string } };
      const duplicate = await fetch(`${listening.url}/v1/runs/${run.id}/reconcile`, {
        method: "POST",
        headers: { ...api, "idempotency-key": "inspect-request" },
        body: JSON.stringify({ resolution: "inspect", actor: "tester" }),
      });
      assert.equal((await duplicate.json() as { command: { id: string } }).command.id, inspectBody.command.id);

      const inspectLease = await (await fetch(`${listening.url}/v1/connector/outlook-1/commands/lease`, {
        method: "POST",
        headers: connector,
        body: JSON.stringify({ maxCommands: 1 }),
      })).json() as { commands: Array<{ commandId: string; type: string; arguments: Record<string, unknown> }> };
      assert.equal(inspectLease.commands[0]?.type, "reconcile");
      assert.equal(inspectLease.commands[0]?.arguments.resolution, undefined);
      await fetch(`${listening.url}/v1/connector/outlook-1/commands/${inspectLease.commands[0]!.commandId}/complete`, {
        method: "POST",
        headers: connector,
        body: JSON.stringify({ status: "succeeded", result: { state: "draft", resolved: false } }),
      });
      assert.equal((await (await fetch(`${listening.url}/v1/runs/${run.id}`, { headers: api })).json() as { status: string }).status, "send_unknown");

      const sentRequest = await fetch(`${listening.url}/v1/runs/${run.id}/reconcile/sent`, {
        method: "POST",
        headers: { ...api, "idempotency-key": "sent-request" },
        body: "{}",
      });
      assert.equal(sentRequest.status, 202);
      const sentLease = await (await fetch(`${listening.url}/v1/connector/outlook-1/commands/lease`, {
        method: "POST",
        headers: connector,
        body: JSON.stringify({ maxCommands: 1 }),
      })).json() as { commands: Array<{ commandId: string; type: string; arguments: Record<string, unknown> }> };
      assert.equal(sentLease.commands[0]?.type, "reconcile");
      assert.equal(sentLease.commands[0]?.arguments.resolution, "sent");
      const completed = await fetch(`${listening.url}/v1/connector/outlook-1/commands/${sentLease.commands[0]!.commandId}/complete`, {
        method: "POST",
        headers: connector,
        body: JSON.stringify({ status: "succeeded", result: { state: "sent", resolved: true } }),
      });
      assert.equal(completed.status, 200);
      assert.equal((await (await fetch(`${listening.url}/v1/runs/${run.id}`, { headers: api })).json() as { status: string }).status, "sent");
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS count FROM connector_commands WHERE kind = 'reconcile' AND status = 'pending'").get() as { count: number }).count,
        0,
      );

      const tooLate = await fetch(`${listening.url}/v1/runs/${run.id}/reconcile/not-sent`, {
        method: "POST",
        headers: api,
        body: "{}",
      });
      assert.equal(tooLate.status, 409);
      const app = await (await fetch(`${listening.url}/app.js`)).text();
      assert.match(app, /data-resolution="not-sent"/u);
    } finally {
      await service.close();
      db.close();
    }
  });

  it("commits cancellation before a failing OpenCode abort and never leases the approved send", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const mail = upsertMail(db, {
      mailboxId: "outlook-1",
      providerMessageId: "cancel-api",
      entryId: "source-entry-cancel",
      storeId: "store-1",
      subject: "Cancel API",
    });
    let run = createManualRun(db, mail.id, { action: "ai-review-reply", prompt: "draft" }).run;
    run = updateRunStatus(db, run.id, "dispatching", { incrementAttempt: true });
    run = updateRunStatus(db, run.id, "running");
    const draft = createDraft(db, run, "approved but not sent");
    enqueueConnectorCommand(db, "draft.create", {
      draftId: draft.id,
      runId: run.id,
      version: draft.version,
    }, "server-cancel-create");
    const create = leaseConnectorCommands(db, "outlook-1", "outlook-1", 1)[0]!;
    completeConnectorCommand(db, String(create.id), "outlook-1", {
      draftId: draft.id,
      version: draft.version,
      locator: { entryId: "draft-entry-cancel", storeId: "store-1" },
      contentHash: "outlook-cancel-hash",
    });
    const approval = requestSendApproval(db, draft.id);
    decideApproval(db, approval.id, "approved", "tester");
    const timestamp = new Date().toISOString();
    db.prepare(
      `INSERT INTO opencode_sessions(
         id, run_id, session_id, strategy, stable_marker, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'per-message', ?, 'idle', ?, ?)`,
    ).run("session-row-cancel", run.id, "session-cancel", `mailflow-run:${run.id}`, timestamp, timestamp);

    const service = createMailflowServer({
      host: "127.0.0.1",
      port: 0,
      database: db,
      apiToken: API_TOKEN,
      connectorToken: CONNECTOR_TOKEN,
      openCode: {
        ...fakeOpenCode,
        async abort() { throw new Error("simulated abort outage"); },
      },
      workerEnabled: false,
    });
    const listening = await service.listen();
    try {
      const cancelled = await fetch(`${listening.url}/v1/runs/${run.id}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(cancelled.status, 200);
      assert.equal((await cancelled.json() as { status: string }).status, "cancelled");
      assert.deepEqual(leaseConnectorCommands(db, "outlook-1", "outlook-1", 10), []);
      assert.equal(
        (db.prepare("SELECT status FROM connector_commands WHERE kind = 'draft.send'").get() as { status: string }).status,
        "cancelled",
      );
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE aggregate_id = ? AND action = 'opencode.abort_failed_after_cancel'").get(run.id) as { count: number }).count,
        1,
      );
    } finally {
      await service.close();
      db.close();
    }
  });

  it("refuses an unauthenticated non-loopback listener", () => {
    assert.throws(() => createMailflowServer({ host: "0.0.0.0", databasePath: ":memory:" }), /requires both apiToken and connectorToken/);
  });

  it("requires production-grade tokens unless an explicit unsafe loopback test option is used", () => {
    assert.throws(() => createMailflowServer({ host: "127.0.0.1", databasePath: ":memory:" }), /run `mailflow init`/u);
    assert.throws(
      () => createMailflowServer({ host: "127.0.0.1", databasePath: ":memory:", apiToken: "s".repeat(64), connectorToken: "s".repeat(64) }),
      /must be different/u,
    );
    assert.throws(
      () => createMailflowServer({
        host: "127.0.0.1",
        databasePath: ":memory:",
        apiToken: "short-api-token",
        connectorToken: CONNECTOR_TOKEN,
      }),
      /at least 32 UTF-8 bytes/u,
    );
    assert.throws(
      () => createMailflowServer({
        host: "127.0.0.1",
        databasePath: ":memory:",
        apiToken: "replace-with-a-long-random-api-token-value",
        connectorToken: CONNECTOR_TOKEN,
      }),
      /public placeholder/u,
    );
    const db = openMailflowDatabase({ path: ":memory:" });
    createMailflowServer({
      host: "127.0.0.1",
      database: db,
      openCode: fakeOpenCode,
      workerEnabled: false,
      allowUnauthenticatedLoopback: true,
    });
    db.close();
  });
});
