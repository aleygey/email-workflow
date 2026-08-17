import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreClientError, MailflowCoreClient } from "../../src/mcp/core-client.js";

const requests: Array<{ method?: string; url: string; authorization?: string; body: unknown }> = [];

const fetchMock: typeof fetch = async (input, init) => {
  const url = String(input);
  const headers = new Headers(init?.headers);
  requests.push({
    method: init?.method,
    url,
    authorization: headers.get("authorization") ?? undefined,
    body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
  });
  if (url.endsWith("/v1/runs/slow")) {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  }
  if (url.endsWith("/v1/runs/unauthorized")) {
    return new Response(JSON.stringify({ message: "secret internal authentication detail" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response(JSON.stringify({ ok: true, url }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

test("Core client sends bearer token and encodes IDs/query parameters", async () => {
  requests.length = 0;
  const client = new MailflowCoreClient({
    baseUrl: "http://127.0.0.1:8798",
    token: "test-token",
    fetchImpl: fetchMock,
  });
  await client.searchMails({ query: "中文 & mail", folder: "收件箱", limit: 5 });
  await client.getMail("mail/id with spaces");
  assert.equal(requests[0]?.authorization, "Bearer test-token");
  assert.match(requests[0]?.url ?? "", /\/v1\/mails\?/u);
  assert.match(requests[0]?.url ?? "", /query=%E4%B8%AD%E6%96%87/u);
  assert.equal(requests[1]?.url, "http://127.0.0.1:8798/v1/mails/mail%2Fid%20with%20spaces");
});

test("Core client maps authentication and timeout failures to safe codes", async () => {
  const client = new MailflowCoreClient({
    baseUrl: "http://127.0.0.1:8798",
    timeoutMs: 100,
    fetchImpl: fetchMock,
  });
  await assert.rejects(
    client.getRun("unauthorized"),
    (error: unknown) =>
      error instanceof CoreClientError &&
      error.code === "CORE_AUTH_ERROR" &&
      !error.message.includes("secret internal"),
  );
  await assert.rejects(
    client.getRun("slow"),
    (error: unknown) => error instanceof CoreClientError && error.code === "CORE_TIMEOUT" && error.retryable,
  );
});

test("Core client rejects plaintext non-loopback URLs by default", () => {
  assert.throws(
    () => new MailflowCoreClient({ baseUrl: "http://192.0.2.10:8798" }),
    (error: unknown) => error instanceof CoreClientError && error.code === "INSECURE_BASE_URL",
  );
});
