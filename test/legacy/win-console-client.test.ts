import assert from "node:assert/strict";
import { test } from "node:test";
import {
  WinConsoleCapabilityClient,
  createMailflowCapabilityManifest,
} from "../../src/legacy/win-console-client.js";

test("WinConsole adapter registers exact legacy tools/events and heartbeats its lease", async () => {
  const requests: Array<{ url: string; authorization?: string; body: Record<string, unknown> }> = [];
  const fetchMock: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const url = String(input);
    requests.push({ url, authorization: headers.get("authorization") ?? undefined, body });
    const response = url.endsWith("/api/external-capabilities/register")
      ? {
          registrationId: "registration_1",
          heartbeatPath: "/api/external-capabilities/registration_1/heartbeat",
          leaseToken: "lease-secret",
          leaseSeconds: 30,
        }
      : { ok: true };
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const client = new WinConsoleCapabilityClient({
    baseUrl: "http://127.0.0.1:8799",
    token: "plugin-token",
    instanceId: "instance-test",
    fetchImpl: fetchMock,
  });
  const manifest = createMailflowCapabilityManifest("http://127.0.0.1:8798");
  const lease = await client.register(manifest);
  await client.heartbeat(lease);
  assert.equal(requests[0]?.url, "http://127.0.0.1:8799/api/external-capabilities/register");
  assert.equal(requests[0]?.authorization, "Bearer plugin-token");
  assert.deepEqual(requests[0]?.body.tools, ["outlook_search", "outlook_read", "outlook_attachments"]);
  assert.deepEqual(requests[0]?.body.events, ["mailflow:queued", "mailflow:session", "mailflow:sent"]);
  assert.equal(
    requests[1]?.url,
    "http://127.0.0.1:8799/api/external-capabilities/registration_1/heartbeat",
  );
  assert.equal(requests[1]?.body.leaseToken, "lease-secret");
  assert.equal(requests[1]?.body.status, "ready");
});
