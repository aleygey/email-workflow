import assert from "node:assert/strict";
import { test } from "node:test";
import { MailflowMcpServer } from "../../src/mcp/server.js";
import { MailflowToolExecutor, type MailflowCoreApi } from "../../src/mcp/tools.js";

class FakeCore implements MailflowCoreApi {
  readonly calls: Array<{ method: string; args: unknown[] }> = [];

  async searchMails(input: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method: "searchMails", args: [input] });
    return { items: [{ id: "mail_1", subject: "测试" }] };
  }

  async getMail(mailId: string, input: Record<string, unknown> = {}): Promise<unknown> {
    this.calls.push({ method: "getMail", args: [mailId, input] });
    return {
      id: mailId,
      subject: "测试",
      entryId: "replayable-outlook-id",
      storeId: "provider-store-id",
      raw: { accessToken: "must-not-leak" },
    };
  }

  async listAttachments(mailId: string): Promise<unknown> {
    this.calls.push({ method: "listAttachments", args: [mailId] });
    return [{ id: "att_1", name: "报告.pdf" }];
  }

  async exportAttachment(mailId: string, attachmentId: string): Promise<unknown> {
    this.calls.push({ method: "exportAttachment", args: [mailId, attachmentId] });
    return { mailId, attachmentId, exportId: "export_1" };
  }

  async createReplyDraft(mailId: string, input: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method: "createReplyDraft", args: [mailId, input] });
    return { id: "draft_1" };
  }

  async getRun(runId: string): Promise<unknown> {
    this.calls.push({ method: "getRun", args: [runId] });
    return { id: runId, status: "running" };
  }

  async requestSend(draftId: string, input: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method: "requestSend", args: [draftId, input] });
    return { approvalId: "approval_1", status: "pending" };
  }
}

test("MCP lifecycle exposes all canonical tools and legacy aliases", async () => {
  const core = new FakeCore();
  const server = new MailflowMcpServer(new MailflowToolExecutor(core));
  const beforeInitialize = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(beforeInitialize?.error?.code, -32002);

  const initialized = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  assert.equal((initialized?.result as { protocolVersion: string }).protocolVersion, "2025-06-18");
  const listed = await server.handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  const names = ((listed?.result as { tools: Array<{ name: string }> }).tools ?? []).map((tool) => tool.name);
  assert.deepEqual(names.slice(0, 7), [
    "mail_search",
    "mail_get",
    "mail_list_attachments",
    "mail_export_attachment",
    "mail_create_reply_draft",
    "mail_get_run",
    "mail_request_send",
  ]);
  assert.ok(names.includes("outlook_search"));
  assert.ok(names.includes("outlook_read"));
  assert.ok(names.includes("outlook_attachments"));
});

test("legacy read lookup resolves to an opaque mail ID and preserves compatibility field", async () => {
  const core = new FakeCore();
  const server = new MailflowMcpServer(new MailflowToolExecutor(core));
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  const response = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "outlook_read", arguments: { folder: "收件箱", subjectContains: "测试", thread: true } },
  });
  const result = response?.result as {
    structuredContent: { id: string; opaqueMailId: string };
    isError?: boolean;
  };
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.id, "mail_1");
  assert.equal(result.structuredContent.opaqueMailId, "mail_1");
  assert.equal((result.structuredContent as Record<string, unknown>).entryId, "mail_1");
  assert.equal("storeId" in result.structuredContent, false);
  assert.equal("raw" in result.structuredContent, false);
  assert.deepEqual(core.calls.map((call) => call.method), ["searchMails", "getMail"]);
});

test("mail_request_send creates approval only and unknown tools return safe tool errors", async () => {
  const core = new FakeCore();
  const server = new MailflowMcpServer(new MailflowToolExecutor(core));
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  const sent = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "mail_request_send", arguments: { draftId: "draft_1", reason: "请审批" } },
  });
  assert.equal((sent?.result as { structuredContent: { status: string } }).structuredContent.status, "pending");
  const unknown = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "mail_send_now", arguments: {} },
  });
  assert.equal((unknown?.result as { isError: boolean }).isError, true);
});

test("MCP supports ping, parse-neutral notifications, and JSON-RPC batches", async () => {
  const server = new MailflowMcpServer(new MailflowToolExecutor(new FakeCore()));
  assert.deepEqual(await server.handleMessage({ jsonrpc: "2.0", id: "ping", method: "ping" }), {
    jsonrpc: "2.0",
    id: "ping",
    result: {},
  });
  assert.equal(
    await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
    undefined,
  );
  const batch = await server.handlePayload([
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ]);
  assert.equal(Array.isArray(batch), true);
  assert.equal((batch as unknown[]).length, 1);
});
