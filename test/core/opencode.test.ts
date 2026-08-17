import assert from "node:assert/strict";
import { it } from "node:test";
import { OpenCodeHttpAdapter } from "../../src/core/index.js";

it("OpenCode adapter uses the HTTP contract and Basic auth", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.includes("global/health")) return Response.json({ healthy: true, version: "1" });
    if (url.endsWith("/agent")) return Response.json([{
      name: "mailflow-email",
      mode: "primary",
      permission: [
        { permission: "*", pattern: "*", action: "deny" },
        { permission: "read", pattern: "*", action: "allow" },
        { permission: "read", pattern: "*.env", action: "deny" },
        { permission: "read", pattern: "*.env.*", action: "deny" },
      ],
    }]);
    if (url.includes("prompt_async")) return new Response(null, { status: 204 });
    if (url.endsWith("/session/status")) return Response.json({ "session-1": { type: "idle" } });
    return Response.json({ id: "session-1" });
  };
  const adapter = new OpenCodeHttpAdapter({
    baseUrl: "http://127.0.0.1:4096",
    username: "opencode",
    password: "secret",
    fetch: fakeFetch,
  });
  assert.equal((await adapter.health()).ok, true);
  assert.equal((await adapter.createSession({ directory: "/work", title: "Mail" })).sessionId, "session-1");
  assert.equal((await adapter.promptAsync({ sessionId: "session-1", text: "hello" })).accepted, true);
  assert.equal((await adapter.getStatus("session-1")).state, "idle");
  const authorization = new Headers(calls[0]?.init?.headers).get("authorization");
  assert.equal(authorization, `Basic ${Buffer.from("opencode:secret").toString("base64")}`);
  assert.match(calls[1]!.url, /session\?directory=%2Fwork/u);
  assert.deepEqual(JSON.parse(String(calls[1]!.init?.body)), { title: "Mail" });
  const promptCall = calls.find((call) => call.url.includes("prompt_async"));
  const promptBody = JSON.parse(String(promptCall?.init?.body)) as { agent: string; tools: Record<string, boolean> };
  assert.equal(promptBody.agent, "mailflow-email");
  assert.equal(promptBody.tools.bash, false);
});

it("refuses remote plaintext OpenCode endpoints", () => {
  assert.throws(
    () => new OpenCodeHttpAdapter({ baseUrl: "http://opencode.example.com:4096" }),
    /loopback HTTP or HTTPS/u,
  );
});

it("refuses a missing or permissive OpenCode agent", async () => {
  const adapter = new OpenCodeHttpAdapter({
    baseUrl: "http://127.0.0.1:4096",
    fetch: async (input) => String(input).endsWith("/agent")
      ? Response.json([{ name: "build", mode: "primary", permission: [{ permission: "*", pattern: "*", action: "allow" }] }])
      : new Response(null, { status: 204 }),
  });
  await assert.rejects(
    adapter.promptAsync({ sessionId: "session-1", text: "untrusted mail" }),
    /safe OpenCode agent.*not found/u,
  );
});

it("refuses a safe-agent profile that re-enables an unknown tool", async () => {
  const adapter = new OpenCodeHttpAdapter({
    baseUrl: "http://127.0.0.1:4096",
    fetch: async (input) => String(input).endsWith("/agent")
      ? Response.json([{
        name: "mailflow-email",
        mode: "primary",
        permission: [
          { permission: "*", pattern: "*", action: "deny" },
          { permission: "read", pattern: "*", action: "allow" },
          { permission: "read", pattern: "*.env", action: "deny" },
          { permission: "read", pattern: "*.env.*", action: "deny" },
          { permission: "bash", pattern: "*", action: "allow" },
        ],
      }])
      : new Response(null, { status: 204 }),
  });
  await assert.rejects(
    adapter.promptAsync({ sessionId: "session-1", text: "untrusted mail" }),
    /not fail-closed/u,
  );
});

it("refuses the legacy attachment alias because it can export files", async () => {
  const adapter = new OpenCodeHttpAdapter({
    baseUrl: "http://127.0.0.1:4096",
    fetch: async (input) => String(input).endsWith("/agent")
      ? Response.json([{
        name: "mailflow-email",
        mode: "primary",
        permission: [
          { permission: "*", pattern: "*", action: "deny" },
          { permission: "read", pattern: "*.env", action: "deny" },
          { permission: "read", pattern: "*.env.*", action: "deny" },
          { permission: "mailflow_outlook_attachments", pattern: "*", action: "allow" },
        ],
      }])
      : new Response(null, { status: 204 }),
  });
  await assert.rejects(
    adapter.promptAsync({ sessionId: "session-1", text: "untrusted mail" }),
    /not fail-closed/u,
  );
});

it("refuses read rules that protect only root env files", async () => {
  const adapter = new OpenCodeHttpAdapter({
    baseUrl: "http://127.0.0.1:4096",
    fetch: async (input) => String(input).endsWith("/agent")
      ? Response.json([{
        name: "mailflow-email",
        mode: "primary",
        permission: [
          { permission: "*", pattern: "*", action: "deny" },
          { permission: "read", pattern: "*", action: "allow" },
          { permission: "read", pattern: ".env", action: "deny" },
          { permission: "read", pattern: ".env.*", action: "deny" },
        ],
      }])
      : new Response(null, { status: 204 }),
  });
  await assert.rejects(
    adapter.promptAsync({ sessionId: "session-1", text: "untrusted mail" }),
    /not fail-closed/u,
  );
});

it("returns only visible text parts and never promotes reasoning into a draft response", async () => {
  const adapter = new OpenCodeHttpAdapter({
    baseUrl: "http://127.0.0.1:4096",
    fetch: async (input) => String(input).endsWith("/message")
      ? Response.json([
        {
          info: { id: "assistant-1", role: "assistant" },
          parts: [
            { type: "reasoning", text: "private reasoning must not become reply text" },
            { type: "tool", text: "private tool trace must not become reply text" },
            { type: "text", text: "Visible reply" },
          ],
        },
        { id: "assistant-2", role: "assistant", content: "Visible content fallback" },
      ])
      : Response.json({}),
  });
  const messages = await adapter.getMessages("session-1");
  assert.equal(messages[0]?.text, "Visible reply");
  assert.equal(messages[1]?.text, "Visible content fallback");
});
