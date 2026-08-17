import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DurableWorker,
  completeConnectorCommand,
  ingestMailEvent,
  leaseConnectorCommands,
  listApprovals,
  listRuns,
  openMailflowDatabase,
  retryRun,
  saveRule,
  type OpenCodeAdapterLike,
  type OpenCodeMessage,
  type OpenCodeSessionStatus,
} from "../../src/core/index.js";

class FakeOpenCode implements OpenCodeAdapterLike {
  creates = 0;
  prompts = 0;
  status: OpenCodeSessionStatus = { state: "idle" };
  messages: OpenCodeMessage[] = [];
  failCreates = 0;
  autoRespond = true;
  aborts = 0;

  async health() { return { ok: true }; }
  async createSession() {
    this.creates += 1;
    if (this.failCreates-- > 0) throw new Error("OpenCode offline");
    return { sessionId: `session-${this.creates}` };
  }
  async promptAsync(input: { text: string }) {
    this.prompts += 1;
    this.messages.push({ id: `user-${this.prompts}`, role: "user", text: input.text });
    if (this.autoRespond) {
      this.messages.push({ id: `assistant-${this.prompts}`, role: "assistant", text: `Suggested reply ${this.prompts}` });
    }
    return { accepted: true, messageId: `message-${this.prompts}` };
  }
  async getStatus() { return this.status; }
  async getMessages() { return this.messages; }
  async abort() { this.aborts += 1; }
}

class PausingFirstCreateOpenCode extends FakeOpenCode {
  private signalCreateStarted!: () => void;
  private releaseCreate!: () => void;
  readonly firstCreateStarted = new Promise<void>((resolve) => {
    this.signalCreateStarted = resolve;
  });
  private readonly firstCreateReleased = new Promise<void>((resolve) => {
    this.releaseCreate = resolve;
  });

  override async createSession() {
    this.creates += 1;
    if (this.creates === 1) {
      this.signalCreateStarted();
      await this.firstCreateReleased;
    }
    return { sessionId: `session-${this.creates}` };
  }

  resumeFirstCreate(): void {
    this.releaseCreate();
  }
}

describe("durable worker", () => {
  it("creates only one OpenCode session for duplicate delivery", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const fake = new FakeOpenCode();
    saveRule(db, {
      id: "session-rule",
      name: "Session",
      enabled: true,
      action: { kind: "trigger-session", workspace: "/tmp/work", prompt: "Analyze" },
    });
    for (let index = 0; index < 10; index += 1) {
      ingestMailEvent(db, {
        connectorId: "outlook",
        eventId: `event-${index}`,
        mail: { mailboxId: "work", providerMessageId: "same-message", subject: "Issue" },
      });
    }
    const worker = new DurableWorker({ database: db, openCode: fake });
    await worker.tick();
    assert.equal(fake.creates, 1);
    assert.equal(fake.prompts, 1);
    assert.equal(listRuns(db).length, 1);
    assert.equal(listRuns(db)[0]?.status, "succeeded");
    db.close();
  });

  it("reuses a session for the same conversation", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const fake = new FakeOpenCode();
    saveRule(db, {
      id: "conversation-rule",
      name: "Conversation",
      enabled: true,
      action: { kind: "trigger-session", sessionStrategy: "per-conversation", prompt: "Analyze" },
    });
    for (let index = 1; index <= 2; index += 1) {
      ingestMailEvent(db, {
        connectorId: "outlook",
        eventId: `event-${index}`,
        mail: { mailboxId: "work", providerMessageId: `message-${index}`, conversationId: "conversation", subject: `Issue ${index}` },
      });
    }
    const worker = new DurableWorker({ database: db, openCode: fake });
    await worker.tick();
    assert.deepEqual(listRuns(db).map((run) => run.status).sort(), ["retry_wait", "succeeded"]);
    db.prepare("UPDATE workflow_runs SET next_attempt_at = ? WHERE status = 'retry_wait'").run(new Date(0).toISOString());
    await worker.tick();
    assert.equal(fake.creates, 1);
    assert.equal(fake.prompts, 2);
    assert.deepEqual(listRuns(db).map((run) => run.status), ["succeeded", "succeeded"]);
    db.close();
  });

  it("serializes two queued turns onto an existing conversation session without livelock", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const fake = new FakeOpenCode();
    saveRule(db, {
      id: "serialized-conversation",
      name: "Serialized conversation",
      enabled: true,
      action: { kind: "trigger-session", sessionStrategy: "per-conversation", prompt: "Analyze" },
    });
    ingestMailEvent(db, {
      connectorId: "outlook",
      eventId: "serialized-1",
      mail: { mailboxId: "work", providerMessageId: "serialized-message-1", conversationId: "shared", subject: "One" },
    });
    const worker = new DurableWorker({ database: db, openCode: fake, backoffBaseMs: 1 });
    await worker.tick();

    for (let index = 2; index <= 3; index += 1) {
      ingestMailEvent(db, {
        connectorId: "outlook",
        eventId: `serialized-${index}`,
        mail: { mailboxId: "work", providerMessageId: `serialized-message-${index}`, conversationId: "shared", subject: `Mail ${index}` },
      });
    }
    await worker.tick();
    assert.equal(listRuns(db).filter((run) => run.status === "retry_wait").length, 1);
    assert.equal(listRuns(db).filter((run) => run.status === "succeeded").length, 2);

    db.prepare("UPDATE workflow_runs SET next_attempt_at = ? WHERE status = 'retry_wait'").run(new Date(0).toISOString());
    await worker.tick();
    assert.equal(fake.creates, 1);
    assert.equal(fake.prompts, 3);
    assert.ok(listRuns(db).every((run) => run.status === "succeeded"));
    db.close();
  });

  it("elects one conversation dispatcher across concurrent workers before a session exists", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const fake = new PausingFirstCreateOpenCode();
    saveRule(db, {
      id: "concurrent-conversation",
      name: "Concurrent conversation",
      enabled: true,
      action: { kind: "trigger-session", sessionStrategy: "per-conversation", prompt: "Analyze" },
    });
    for (let index = 1; index <= 2; index += 1) {
      ingestMailEvent(db, {
        connectorId: "outlook",
        eventId: `concurrent-${index}`,
        mail: {
          mailboxId: "work",
          providerMessageId: `concurrent-message-${index}`,
          conversationId: "concurrent-shared",
          subject: `Concurrent ${index}`,
        },
      });
    }

    const firstTick = new DurableWorker({ database: db, openCode: fake, workerId: "worker-a" }).tick();
    await fake.firstCreateStarted;
    await new DurableWorker({ database: db, openCode: fake, workerId: "worker-b" }).tick();
    assert.equal(fake.creates, 1, "the second worker must wait while the elected run creates the shared session");
    assert.equal(listRuns(db).filter((run) => run.status === "dispatching").length, 1);
    assert.equal(listRuns(db).filter((run) => run.status === "retry_wait").length, 1);

    fake.resumeFirstCreate();
    await firstTick;
    db.prepare("UPDATE workflow_runs SET next_attempt_at = ? WHERE status = 'retry_wait'").run(new Date(0).toISOString());
    await new DurableWorker({ database: db, openCode: fake, workerId: "worker-c" }).tick();
    assert.equal(fake.creates, 1);
    assert.equal(fake.prompts, 2);
    assert.ok(listRuns(db).every((run) => run.status === "succeeded"));
    db.close();
  });

  it("isolates per-conversation sessions by mailbox and execution scope", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const fake = new FakeOpenCode();
    saveRule(db, {
      id: "scope-a",
      name: "Scope A",
      enabled: true,
      match: { subjectContains: "Alpha" },
      action: { kind: "trigger-session", sessionStrategy: "per-conversation", workspace: "/workspace/a", agent: "mail-a" },
    });
    saveRule(db, {
      id: "scope-b",
      name: "Scope B",
      enabled: true,
      match: { subjectContains: "Beta" },
      action: { kind: "trigger-session", sessionStrategy: "per-conversation", workspace: "/workspace/b", agent: "mail-b" },
    });
    ingestMailEvent(db, {
      connectorId: "outlook",
      eventId: "scope-alpha",
      mail: { mailboxId: "work", providerMessageId: "scope-alpha", conversationId: "same-id", subject: "Alpha" },
    });
    ingestMailEvent(db, {
      connectorId: "outlook",
      eventId: "scope-beta",
      mail: { mailboxId: "work", providerMessageId: "scope-beta", conversationId: "same-id", subject: "Beta" },
    });
    await new DurableWorker({ database: db, openCode: fake }).tick();
    assert.equal(fake.creates, 2, "different rule/workspace/agent scopes must not share a session");

    saveRule(db, {
      id: "mailbox-scope",
      name: "Mailbox scope",
      enabled: true,
      match: { subjectContains: "Mailbox" },
      action: { kind: "trigger-session", sessionStrategy: "per-conversation", workspace: "/workspace/common", agent: "mail-common" },
    });
    for (const mailboxId of ["mailbox-a", "mailbox-b"]) {
      ingestMailEvent(db, {
        connectorId: "outlook",
        eventId: `mailbox-${mailboxId}`,
        mail: { mailboxId, providerMessageId: `message-${mailboxId}`, conversationId: "same-id", subject: "Mailbox" },
      });
    }
    await new DurableWorker({ database: db, openCode: fake }).tick();
    assert.equal(fake.creates, 4, "identical conversation IDs in different mailboxes must remain isolated");
    db.close();
  });

  it("creates a draft and approval instead of sending AI replies", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const fake = new FakeOpenCode();
    saveRule(db, {
      id: "reply-rule",
      name: "Reply",
      enabled: true,
      action: { kind: "ai-review-reply", prompt: "Draft a reply" },
    });
    ingestMailEvent(db, {
      connectorId: "outlook",
      eventId: "reply-event",
      mail: { mailboxId: "work", providerMessageId: "reply-message", subject: "Question" },
    });
    await new DurableWorker({ database: db, openCode: fake }).tick();
    assert.equal(listRuns(db)[0]?.status, "running");
    assert.equal(listApprovals(db, "pending").length, 0);
    completeDraftSync(db);
    assert.equal(listRuns(db)[0]?.status, "awaiting_approval");
    assert.equal(listApprovals(db, "pending").length, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM connector_commands WHERE kind = 'draft.send'").get() as { count: number }).count, 0);
    assert.equal((db.prepare("SELECT body_text FROM drafts").get() as { body_text: string }).body_text, "Suggested reply 1");
    db.close();
  });

  it("waits for a new assistant message after this run prompt", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const fake = new FakeOpenCode();
    fake.autoRespond = false;
    fake.messages.push({ id: "old-assistant", role: "assistant", text: "Old unrelated reply" });
    saveRule(db, {
      id: "boundary-rule",
      name: "Boundary",
      enabled: true,
      action: { kind: "ai-review-reply", sessionStrategy: "pinned-session", pinnedSessionId: "shared", prompt: "Draft" },
    });
    ingestMailEvent(db, {
      connectorId: "outlook",
      eventId: "boundary-event",
      mail: { mailboxId: "work", providerMessageId: "boundary-message", subject: "Question" },
    });
    const worker = new DurableWorker({ database: db, openCode: fake });
    await worker.tick();
    assert.equal(listRuns(db)[0]?.status, "running");
    assert.equal(listApprovals(db, "pending").length, 0);
    fake.messages.push({ id: "new-assistant", role: "assistant", text: "New reply for this mail" });
    await worker.tick();
    assert.equal(listRuns(db)[0]?.status, "running");
    assert.equal(listApprovals(db, "pending").length, 0);
    completeDraftSync(db);
    assert.equal(listRuns(db)[0]?.status, "awaiting_approval");
    assert.equal((db.prepare("SELECT body_text FROM drafts").get() as { body_text: string }).body_text, "New reply for this mail");
    db.close();
  });

  it("retries temporary OpenCode failures with bounded backoff", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const fake = new FakeOpenCode();
    fake.failCreates = 1;
    saveRule(db, { id: "retry-rule", name: "Retry", enabled: true, action: "trigger-session" });
    ingestMailEvent(db, {
      connectorId: "outlook",
      eventId: "retry-event",
      mail: { mailboxId: "work", providerMessageId: "retry-message", subject: "Retry" },
    });
    const worker = new DurableWorker({ database: db, openCode: fake, backoffBaseMs: 1, maxAttempts: 3 });
    await worker.tick();
    assert.equal(listRuns(db)[0]?.status, "retry_wait");
    db.prepare("UPDATE workflow_runs SET next_attempt_at = ?").run(new Date(0).toISOString());
    await worker.tick();
    assert.equal(listRuns(db)[0]?.status, "succeeded");
    assert.equal(fake.creates, 2);
    db.close();
  });

  it("recovers an expired dispatch lease without submitting a recorded prompt twice", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const fake = new FakeOpenCode();
    fake.messages.push({ id: "assistant-recovered", role: "assistant", text: "Recovered response" });
    saveRule(db, { id: "lease-rule", name: "Lease", enabled: true, action: "trigger-session" });
    ingestMailEvent(db, {
      connectorId: "outlook",
      eventId: "lease-event",
      mail: { mailboxId: "work", providerMessageId: "lease-message", subject: "Lease" },
    });
    const run = listRuns(db)[0]!;
    const timestamp = new Date(0).toISOString();
    db.prepare(
      `UPDATE workflow_runs
          SET status = 'dispatching', attempt_count = 1, lease_owner = 'crashed-worker',
              lease_expires_at = ?, updated_at = ?
        WHERE id = ?`,
    ).run(timestamp, timestamp, run.id);
    db.prepare(
      `INSERT INTO run_attempts(id, run_id, attempt, status, started_at)
       VALUES ('attempt-crashed', ?, 1, 'dispatching', ?)`,
    ).run(run.id, timestamp);
    db.prepare(
      `INSERT INTO opencode_sessions(
         id, run_id, session_id, strategy, stable_marker, status, prompt_hash, prompt_sent_at, created_at, updated_at
       ) VALUES ('session-row', ?, 'already-submitted', 'per-message', ?, 'running', 'hash', ?, ?, ?)`,
    ).run(run.id, `mailflow-run:${run.id}`, timestamp, timestamp, timestamp);

    await new DurableWorker({ database: db, openCode: fake, workerId: "replacement-worker" }).tick();
    assert.equal(listRuns(db)[0]?.status, "succeeded");
    assert.equal(fake.creates, 0);
    assert.equal(fake.prompts, 0);
    assert.equal((db.prepare("SELECT status FROM run_attempts WHERE id = 'attempt-crashed'").get() as { status: string }).status, "recovered");
    db.close();
  });

  it("dead-letters a timed-out run and makes an explicit retry use a fresh session", async () => {
    const db = openMailflowDatabase({ path: ":memory:" });
    const fake = new FakeOpenCode();
    fake.status = { state: "busy" };
    saveRule(db, { id: "timeout-rule", name: "Timeout", enabled: true, action: "trigger-session" });
    ingestMailEvent(db, {
      connectorId: "outlook",
      eventId: "timeout-event",
      mail: { mailboxId: "work", providerMessageId: "timeout-message", subject: "Timeout" },
    });
    const worker = new DurableWorker({ database: db, openCode: fake, runningTimeoutMs: 60_000 });
    await worker.tick();
    const runId = listRuns(db)[0]!.id;
    assert.equal(getStatus(db, runId), "running");
    db.prepare("UPDATE workflow_runs SET lease_expires_at = ? WHERE id = ?").run(new Date(0).toISOString(), runId);

    await worker.tick();
    assert.equal(getStatus(db, runId), "dead_letter");
    assert.equal(fake.aborts, 1);
    assert.equal((db.prepare("SELECT status FROM opencode_sessions WHERE run_id = ?").get(runId) as { status: string }).status, "timed_out");

    retryRun(db, runId);
    fake.status = { state: "idle" };
    fake.messages = [];
    await worker.tick();
    assert.equal(getStatus(db, runId), "succeeded");
    assert.equal(fake.creates, 2);
    assert.equal(fake.prompts, 2);
    db.close();
  });
});

function completeDraftSync(db: ReturnType<typeof openMailflowDatabase>): void {
  const command = leaseConnectorCommands(db, "outlook", "outlook", 10)
    .find((item) => item.kind === "draft.create");
  assert.ok(command, "draft.create must be queued before approval");
  const payload = command.payload as Record<string, unknown>;
  completeConnectorCommand(db, String(command.id), "outlook", {
    draftId: String(payload.draftId),
    version: Number(payload.version),
    locator: { entryId: `outlook-${String(payload.draftId)}`, storeId: "store" },
    contentHash: `outlook-hash-${String(payload.draftId)}`,
  });
}

function getStatus(database: ReturnType<typeof openMailflowDatabase>, runId: string): string {
  return (database.prepare("SELECT status FROM workflow_runs WHERE id = ?").get(runId) as { status: string }).status;
}
