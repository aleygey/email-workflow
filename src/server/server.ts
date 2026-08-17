import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openMailflowDatabase } from "../core/database.js";
import { OpenCodeHttpAdapter, type OpenCodeAdapterOptions } from "../core/opencode.js";
import {
  appendAudit,
  cancelRun,
  completeConnectorCommand,
  createDraft,
  createManualRun,
  decideApproval,
  enqueueConnectorCommand,
  getApproval,
  getDraft,
  getMail,
  getRule,
  getRun,
  getRunReconciliation,
  ingestMailEvent,
  leaseConnectorCommands,
  listApprovals,
  listMails,
  listRules,
  listRuleVersions,
  listRuns,
  matchesRule,
  normalizeRule,
  requestSendApproval,
  requestRunReconciliation,
  retryRun,
  reviseDraft,
  saveRule,
  scanRule,
  setRuleEnabled,
  updateConnectorCheckpoint,
  updateRunStatus,
  upsertMail,
} from "../core/repository.js";
import type {
  DomainEvent,
  JsonObject,
  MailEventInput,
  OpenCodeAdapterLike,
  RuleDefinition,
  WorkflowRun,
} from "../core/types.js";
import { DurableWorker } from "../core/worker.js";
import { asBoolean, asString, clampInteger, isRecord, newId, nowIso, parseJson, sha256 } from "../core/util.js";
import { ServerEventHub } from "./events.js";

type Row = Record<string, unknown>;

export interface MailflowServerOptions {
  host?: string;
  port?: number;
  database?: DatabaseSync;
  databasePath?: string;
  migrationsDir?: string;
  apiToken?: string;
  connectorToken?: string;
  allowUnauthenticatedLoopback?: boolean;
  openCode?: OpenCodeAdapterLike;
  openCodeOptions?: OpenCodeAdapterOptions;
  defaultWorkspace?: string;
  pollMs?: number;
  maxAttempts?: number;
  workerEnabled?: boolean;
  maxRequestBytes?: number;
  publicDir?: string;
  legacyImporter?: (bundle: JsonObject, idempotencyKey: string) => Promise<JsonObject> | JsonObject;
  connectorHeartbeatTtlMs?: number;
}

export interface MailflowListenResult {
  host: string;
  port: number;
  url: string;
}

export interface MailflowServer {
  readonly httpServer: Server;
  readonly database: DatabaseSync;
  readonly worker: DurableWorker;
  readonly events: ServerEventHub;
  listen(): Promise<MailflowListenResult>;
  close(): Promise<void>;
  startWorker(): void;
  stopWorker(): void;
  tickWorker(): Promise<void>;
  publish(event: DomainEvent): void;
}

export function createMailflowServer(options: MailflowServerOptions = {}): MailflowServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8798;
  const apiToken = normalizeToken(options.apiToken);
  const connectorToken = normalizeToken(options.connectorToken);
  const unsafeUnauthenticatedLoopback = options.allowUnauthenticatedLoopback === true && isLoopback(host);
  if (!unsafeUnauthenticatedLoopback) {
    if (!apiToken || !connectorToken) {
      throw new Error("Mailflow requires both apiToken and connectorToken; run `mailflow init` before serving");
    }
    if (apiToken === connectorToken) {
      throw new Error("Mailflow apiToken and connectorToken must be different");
    }
    assertProductionToken("apiToken", apiToken);
    assertProductionToken("connectorToken", connectorToken);
  }

  const ownsDatabase = !options.database;
  const databasePath = options.databasePath ?? resolve(process.cwd(), ".data/mailflow.sqlite");
  if (ownsDatabase && databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true });
  const database = options.database ?? openMailflowDatabase({ path: databasePath, migrationsDir: options.migrationsDir });
  const events = new ServerEventHub();
  const openCode = options.openCode ?? new OpenCodeHttpAdapter(options.openCodeOptions ?? {
    baseUrl: "http://127.0.0.1:4096",
  });
  const worker = new DurableWorker({
    database,
    openCode,
    defaultWorkspace: options.defaultWorkspace,
    maxAttempts: options.maxAttempts,
    onEvent: (event) => events.publish(event),
  });
  let workerTimer: NodeJS.Timeout | undefined;
  const pollMs = Math.max(100, options.pollMs ?? 2_000);
  const maxRequestBytes = Math.max(1_024, options.maxRequestBytes ?? 4 * 1024 * 1024);
  const publicDir = options.publicDir ?? findPublicDirectory();

  const httpServer = createServer((request, response) => {
    void routeRequest({
      request,
      response,
      database,
      worker,
      events,
      openCode,
      apiToken,
      connectorToken,
      maxRequestBytes,
      connectorHeartbeatTtlMs: Math.max(5_000, options.connectorHeartbeatTtlMs ?? 45_000),
      publicDir,
      legacyImporter: options.legacyImporter,
    }).catch((error: unknown) => sendError(response, error));
  });

  const instance: MailflowServer = {
    httpServer,
    database,
    worker,
    events,
    listen: async () => {
      if (!httpServer.listening) {
        await new Promise<void>((resolveListen, reject) => {
          const onError = (error: Error) => reject(error);
          httpServer.once("error", onError);
          httpServer.listen(port, host, () => {
            httpServer.off("error", onError);
            resolveListen();
          });
        });
      }
      if (options.workerEnabled !== false) instance.startWorker();
      const address = httpServer.address() as AddressInfo;
      const displayHost = address.family === "IPv6" ? `[${address.address}]` : address.address;
      return { host: address.address, port: address.port, url: `http://${displayHost}:${address.port}` };
    },
    close: async () => {
      instance.stopWorker();
      events.close();
      if (httpServer.listening) {
        await new Promise<void>((resolveClose, reject) => {
          httpServer.close((error) => error ? reject(error) : resolveClose());
        });
      }
      if (ownsDatabase) database.close();
    },
    startWorker: () => {
      if (workerTimer) return;
      void worker.tick();
      workerTimer = setInterval(() => void worker.tick(), pollMs);
      workerTimer.unref();
    },
    stopWorker: () => {
      if (workerTimer) clearInterval(workerTimer);
      workerTimer = undefined;
    },
    tickWorker: () => worker.tick(),
    publish: (event) => events.publish(event),
  };
  return instance;
}

interface RouteContext {
  request: IncomingMessage;
  response: ServerResponse;
  database: DatabaseSync;
  worker: DurableWorker;
  events: ServerEventHub;
  openCode: OpenCodeAdapterLike;
  apiToken?: string;
  connectorToken?: string;
  maxRequestBytes: number;
  connectorHeartbeatTtlMs: number;
  publicDir?: string;
  legacyImporter?: MailflowServerOptions["legacyImporter"];
}

async function routeRequest(context: RouteContext): Promise<void> {
  const { request, response, database, events } = context;
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", "http://mailflow.local");
  const segments = url.pathname.split("/").filter(Boolean).map(decodePathPart);

  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("cache-control", "no-store");

  if ((method === "GET" || method === "HEAD") && staticFileName(url.pathname)) {
    serveStatic(response, method, context.publicDir, staticFileName(url.pathname)!);
    return;
  }

  if (method === "GET" && (url.pathname === "/health" || url.pathname === "/v1/health")) {
    const checkpoint = latestOutlookCheckpoint(database);
    const outlook = checkpointHealth(checkpoint, context.connectorHeartbeatTtlMs);
    sendJson(response, 200, {
      ok: true,
      service: "mailflow",
      version: "0.1.0",
      time: nowIso(),
      services: {
        core: { ok: true },
        outlook,
        opencode: { ok: null, status: "use /v1/connections or /v1/connections/opencode/test" },
      },
    });
    return;
  }

  const connectorRoute = segments[0] === "v1" && segments[1] === "connector";
  assertAuthorized(request, connectorRoute ? context.connectorToken : context.apiToken);

  if (method === "GET" && url.pathname === "/v1/events") {
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      connection: "keep-alive",
      "cache-control": "no-cache, no-transform",
    });
    events.add(response);
    return;
  }

  if (method === "GET" && url.pathname === "/v1/connections") {
    const checkpoint = latestOutlookCheckpoint(database);
    let opencode: JsonObject;
    try {
      opencode = { status: "connected", ...(await context.openCode.health()) };
    } catch (error) {
      opencode = { status: "unavailable", message: publicErrorMessage(error) };
    }
    sendJson(response, 200, {
      mailflow: { status: "connected" },
      opencode,
      outlook: checkpoint ? { ...mapCheckpoint(checkpoint), ...checkpointHealth(checkpoint, context.connectorHeartbeatTtlMs) } : { ok: false, status: "not_connected" },
    });
    return;
  }

  if (method === "POST" && url.pathname === "/v1/connections/opencode/test") {
    try {
      const health = await context.openCode.health();
      sendJson(response, health.ok ? 200 : 503, health);
    } catch (error) {
      throw new HttpError(503, "OPENCODE_UNAVAILABLE", publicErrorMessage(error), error);
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/connections/outlook/test") {
    const checkpoint = latestOutlookCheckpoint(database);
    if (!checkpoint) throw new HttpError(503, "OUTLOOK_NOT_CONNECTED", "No Outlook connector has checked in");
    const health = checkpointHealth(checkpoint, context.connectorHeartbeatTtlMs);
    if (!health.ok) throw new HttpError(503, "OUTLOOK_STALE", "Outlook connector heartbeat is stale or offline");
    sendJson(response, 200, { ...mapCheckpoint(checkpoint), ...health });
    return;
  }

  if (connectorRoute) {
    await handleConnectorRoute(context, method, segments, url);
    return;
  }

  if (segments[0] === "v1" && segments[1] === "rules") {
    await handleRulesRoute(context, method, segments, url);
    return;
  }

  if (segments[0] === "v1" && segments[1] === "mails") {
    await handleMailsRoute(context, method, segments, url);
    return;
  }

  if (segments[0] === "v1" && segments[1] === "runs") {
    await handleRunsRoute(context, method, segments, url);
    return;
  }

  if (segments[0] === "v1" && segments[1] === "approvals") {
    await handleApprovalsRoute(context, method, segments, url);
    return;
  }

  if (segments[0] === "v1" && segments[1] === "drafts") {
    await handleDraftsRoute(context, method, segments);
    return;
  }

  if (method === "POST" && url.pathname === "/v1/events/ingest") {
    const body = await readJson(request, context.maxRequestBytes);
    const result = ingestOneOrManyEvents(database, body, asString(body.connectorId) || "http");
    for (const item of result) publishIngestEvents(events, item);
    sendJson(response, 202, { results: result });
    return;
  }

  if (method === "POST" && url.pathname === "/v1/legacy/imports") {
    const body = await readJson(request, context.maxRequestBytes);
    const key = asString(request.headers["idempotency-key"]) || `legacy:${asString(body.sourceHash) || sha256(JSON.stringify(body))}`;
    const receipt = context.legacyImporter
      ? await context.legacyImporter(body, key)
      : persistLegacyBundle(database, body, key);
    sendJson(response, receipt.duplicate ? 200 : 201, receipt);
    return;
  }

  if (segments.includes("external-capabilities")) {
    await handleExternalCapabilityRoute(context, method, segments);
    return;
  }

  if (segments[0] === "cap" && segments[1] === "mailflow") {
    await handleLegacyFacade(context, method, segments);
    return;
  }

  throw new HttpError(404, "NOT_FOUND", `No route for ${method} ${url.pathname}`);
}

async function handleConnectorRoute(
  context: RouteContext,
  method: string,
  segments: string[],
  _url: URL,
): Promise<void> {
  const { request, response, database, events } = context;
  const connectorId = segments[2];
  if (!connectorId) throw new HttpError(400, "INVALID_CONNECTOR", "Connector id is required");

  if (method === "POST" && segments[3] === "events" && segments.length === 4) {
    const body = await readJson(request, context.maxRequestBytes);
    const results = ingestOneOrManyEvents(database, body, connectorId);
    for (const item of results) publishIngestEvents(events, item);
    sendJson(response, 202, {
      connectorId,
      accepted: results.length,
      acceptedEventIds: results.map((result) => result.eventId),
      results,
    });
    return;
  }
  if (method === "POST" && segments[3] === "heartbeat" && segments.length === 4) {
    const body = await readJson(request, context.maxRequestBytes);
    updateConnectorCheckpoint(database, connectorId, asString(body.checkpoint) || undefined, asString(body.status) || "connected", body);
    events.publish({ type: "connector.status_changed", at: nowIso(), data: { connectorId, status: asString(body.status) || "connected" } });
    sendJson(response, 200, { ok: true, connectorId, acknowledgedAt: nowIso() });
    return;
  }
  if (method === "POST" && segments[3] === "commands" && segments[4] === "lease" && segments.length === 5) {
    const body = await readJson(request, context.maxRequestBytes);
    const owner = asString(body.owner) || connectorId;
    const commands = leaseConnectorCommands(
      database,
      connectorId,
      owner,
      clampInteger(body.maxCommands ?? body.limit, 20, 1, 100),
      body.leaseSeconds !== undefined
        ? clampInteger(body.leaseSeconds, 30, 1, 300) * 1_000
        : clampInteger(body.leaseMs, 30_000, 1_000, 300_000),
    ).map(toConnectorCommand);
    sendJson(response, 200, { connectorId, owner, commands });
    return;
  }
  if (method === "POST" && segments[3] === "commands" && segments[5] === "complete" && segments.length === 6) {
    const commandId = segments[4];
    const body = await readJson(request, context.maxRequestBytes);
    const owner = asString(body.owner) || connectorId;
    const errorMessage = connectorErrorMessage(body.error);
    const completionStatus = asString(body.status).toLocaleLowerCase();
    const command = completeConnectorCommand(
      database,
      commandId,
      owner,
      isRecord(body.result) ? body.result : {},
      completionStatus === "succeeded" || completionStatus === "completed" ? undefined : errorMessage || "Connector command failed",
    );
    events.publish({ type: "connector.command_completed", at: nowIso(), data: { connectorId, commandId, status: command.status } });
    sendJson(response, 200, command);
    return;
  }
  throw new HttpError(404, "CONNECTOR_ROUTE_NOT_FOUND", "Unknown connector route");
}

async function handleRulesRoute(context: RouteContext, method: string, segments: string[], url: URL): Promise<void> {
  const { request, response, database, events } = context;
  const id = segments[2];
  if (method === "GET" && !id) {
    const rules = listRules(database).map(ruleForApi);
    sendJson(response, 200, { rules, items: rules });
    return;
  }
  if (method === "POST" && !id) {
    const body = await readJson(request, context.maxRequestBytes);
    const rule = saveRule(database, body as unknown as RuleDefinition);
    events.publish({ type: "rule.updated", at: nowIso(), data: { ruleId: rule.id, version: rule.version } });
    sendJson(response, 201, rule);
    return;
  }
  if (method === "POST" && id === "preview" && segments.length === 3) {
    const body = await readJson(request, context.maxRequestBytes);
    const candidate = isRecord(body.rule) ? body.rule : body;
    const rule = normalizeRule(candidate as unknown as RuleDefinition, asString(candidate.id) || "preview");
    const mails = listMails(database, { limit: clampInteger(body.limit, 500, 1, 5_000) })
      .filter((mail) => matchesRule(rule, mail));
    sendJson(response, 200, { valid: true, matched: mails.length, matchedCount: mails.length, mails });
    return;
  }
  const rule = id ? getRule(database, id) : undefined;
  if (!rule) throw new HttpError(404, "RULE_NOT_FOUND", `Rule not found: ${id}`);
  if (method === "GET" && segments.length === 3) {
    sendJson(response, 200, rule);
    return;
  }
  if (method === "PUT" && segments.length === 3) {
    const body = await readJson(request, context.maxRequestBytes);
    const updated = saveRule(database, body as unknown as RuleDefinition, id);
    sendJson(response, 200, updated);
    return;
  }
  if (method === "GET" && segments[3] === "versions") {
    sendJson(response, 200, { versions: listRuleVersions(database, id) });
    return;
  }
  if (method === "POST" && segments[3] === "preview") {
    const body = await readJson(request, context.maxRequestBytes);
    const limit = clampInteger(body.limit ?? url.searchParams.get("limit"), 100, 1, 500);
    sendJson(response, 200, scanRule(database, id, "preview", limit));
    return;
  }
  if (method === "POST" && segments[3] === "enable") {
    const body = await readJson(request, context.maxRequestBytes);
    const enabled = rule.enabled ? rule : setRuleEnabled(database, id, true);
    const mode = asString(body.mode) === "force" ? "force" : "baseline";
    const scan = scanRule(database, id, mode, clampInteger(body.limit, 500, 1, 5_000));
    sendJson(response, 200, { rule: enabled, scan });
    return;
  }
  if (method === "POST" && segments[3] === "disable") {
    sendJson(response, 200, setRuleEnabled(database, id, false));
    return;
  }
  throw new HttpError(404, "RULE_ROUTE_NOT_FOUND", "Unknown rule route");
}

async function handleMailsRoute(context: RouteContext, method: string, segments: string[], url: URL): Promise<void> {
  const { request, response, database, events } = context;
  const mailId = segments[2];
  if (method === "GET" && !mailId) {
    const mails = listMails(database, {
      query: url.searchParams.get("query") ?? undefined,
      folder: url.searchParams.get("folder") ?? undefined,
      mailboxId: url.searchParams.get("mailboxId") ?? undefined,
      fromContains: url.searchParams.get("fromContains") ?? undefined,
      subjectContains: url.searchParams.get("subjectContains") ?? undefined,
      unreadOnly: url.searchParams.get("unreadOnly") === "true",
      limit: clampInteger(url.searchParams.get("limit"), 50, 1, 500),
    });
    sendJson(response, 200, { mails, items: mails, count: mails.length });
    return;
  }
  const mail = mailId ? resolveMail(database, mailId) : undefined;
  if (!mail) throw new HttpError(404, "MAIL_NOT_FOUND", `Mail not found: ${mailId}`);
  if (method === "GET" && segments.length === 3) {
    const runs = listRuns(database, { mailId: mail.id, limit: 100 });
    const includeThread = url.searchParams.get("thread") === "true";
    const thread = includeThread && mail.conversationId
      ? (database.prepare(
        `SELECT id FROM mail_items
          WHERE mailbox_id = ? AND conversation_id = ?
          ORDER BY received_at, id LIMIT 500`,
      ).all(mail.mailboxId, mail.conversationId) as Row[])
        .map((row) => getMail(database, String(row.id)))
        .filter((item): item is NonNullable<ReturnType<typeof getMail>> => item !== undefined)
      : undefined;
    sendJson(response, 200, { ...mail, opaqueMailId: mail.id, runs, thread });
    return;
  }
  if (method === "GET" && segments[3] === "attachments" && segments.length === 4) {
    const attachments = attachmentList(mail);
    sendJson(response, 200, { mailId: mail.id, opaqueMailId: mail.id, attachments, items: attachments });
    return;
  }
  if (method === "POST" && segments[3] === "attachments" && segments[5] === "export") {
    const attachmentId = segments[4];
    const attachment = attachmentList(mail).find((item) => item.id === attachmentId || item.attachmentId === attachmentId);
    if (!attachment) throw new HttpError(404, "ATTACHMENT_NOT_FOUND", `Attachment not found: ${attachmentId}`);
    const body = await readJson(request, context.maxRequestBytes);
    const key = `attachment-export:${mail.id}:${attachment.id}:${sha256(JSON.stringify(body))}`;
    const commandId = enqueueConnectorCommand(database, "attachment.export", {
      mailId: mail.id,
      attachmentId: attachment.id,
      locator: mailLocator(mail),
      index: typeof attachment.index === "number" ? attachment.index : undefined,
      name: asString(attachment.name),
      purpose: asString(body.purpose),
      workspace: asString(body.workspace),
    }, key);
    const command = database.prepare("SELECT * FROM connector_commands WHERE id = ?").get(commandId) as Row;
    if (String(command.status) === "completed") {
      sendJson(response, 200, {
        status: "completed",
        mailId: mail.id,
        attachmentId: attachment.id,
        commandId,
        result: parseJson(command.result_json, {}),
      });
    } else {
      sendJson(response, 202, { status: String(command.status), mailId: mail.id, attachmentId: attachment.id, commandId });
    }
    return;
  }
  if (method === "POST" && segments[3] === "dispatch") {
    const body = await readJson(request, context.maxRequestBytes);
    const requestId = asString(request.headers["idempotency-key"]) || undefined;
    const result = createManualRun(database, mail.id, body, requestId);
    if (result.created) events.publish({ type: "run.created", at: nowIso(), data: { runId: result.run.id, mailId: mail.id } });
    sendJson(response, result.created ? 201 : 200, result);
    return;
  }
  if (method === "POST" && segments[3] === "reply-drafts") {
    const body = await readJson(request, context.maxRequestBytes);
    const bodyText = asString(body.body);
    if (!bodyText) throw new HttpError(400, "DRAFT_BODY_REQUIRED", "Draft body is required");
    let run: WorkflowRun | undefined;
    const requestedRunId = asString(body.runId);
    if (requestedRunId) {
      run = getRun(database, requestedRunId);
      if (!run || run.mailId !== mail.id) throw new HttpError(404, "RUN_NOT_FOUND", "Run does not belong to this mail");
    } else {
      run = createManualRun(database, mail.id, {
        action: "ai-review-reply",
        prompt: "Manual reply draft",
      }).run;
      run = updateRunStatus(database, run.id, "dispatching", { incrementAttempt: true });
      run = updateRunStatus(database, run.id, "running");
    }
    const draft = createDraft(database, run, bodyText, {
      subject: asString(body.subject) || `Re: ${mail.subject.replace(/^Re:\s*/iu, "")}`,
      replyMode: asString(body.replyMode) === "replyAll" ? "replyAll" : "reply",
    });
    const commandId = enqueueConnectorCommand(database, "draft.create", {
      draftId: draft.id,
      runId: run.id,
      mailId: mail.id,
      version: draft.version,
      subject: draft.subject,
      body: draft.body,
      replyMode: draft.replyMode,
      replyAll: draft.replyMode === "replyAll",
      locator: mailLocator(mail),
      contentHash: draft.bodyHash,
    }, `draft-create:${draft.id}`);
    events.publish({ type: "draft.updated", at: nowIso(), data: { draftId: draft.id, runId: run.id } });
    sendJson(response, 201, { draft, commandId, sent: false });
    return;
  }
  throw new HttpError(404, "MAIL_ROUTE_NOT_FOUND", "Unknown mail route");
}

async function handleRunsRoute(context: RouteContext, method: string, segments: string[], url: URL): Promise<void> {
  const { request, response, database, events } = context;
  const id = segments[2];
  if (method === "GET" && !id) {
    const runs = listRuns(database, {
      status: url.searchParams.get("status") ?? undefined,
      mailId: url.searchParams.get("mailId") ?? undefined,
      limit: clampInteger(url.searchParams.get("limit"), 100, 1, 1_000),
    });
    const enriched = runs.map((run) => runSummary(database, run));
    sendJson(response, 200, { runs: enriched, items: enriched, count: enriched.length });
    return;
  }
  const run = id ? getRun(database, id) : undefined;
  if (!run) throw new HttpError(404, "RUN_NOT_FOUND", `Run not found: ${id}`);
  if (method === "GET" && segments.length === 3) {
    sendJson(response, 200, runDetails(database, run));
    return;
  }
  if (["reconcile", "reconciliation"].includes(segments[3] ?? "")) {
    if (method === "GET" && segments.length === 4) {
      sendJson(response, 200, getRunReconciliation(database, id));
      return;
    }
    if (method === "POST" && segments.length <= 5) {
      const body = await readJson(request, context.maxRequestBytes);
      const requested = (segments[4] || asString(body.resolution) || asString(body.action) || "inspect")
        .trim()
        .toLocaleLowerCase()
        .replaceAll("_", "-");
      if (!["inspect", "sent", "not-sent"].includes(requested)) {
        throw new HttpError(400, "INVALID_RECONCILIATION_RESOLUTION", "resolution must be inspect, sent, or not-sent");
      }
      const actor = asString(body.actor) || "local-user";
      const requestKey = asString(request.headers["idempotency-key"]) || newId("request");
      const command = requestRunReconciliation(
        database,
        id,
        requested as "inspect" | "sent" | "not-sent",
        actor,
        requestKey,
      );
      events.publish({
        type: "send.reconciliation_requested",
        at: nowIso(),
        data: { runId: id, commandId: command.id, resolution: requested },
      });
      sendJson(response, 202, { runId: id, resolution: requested, command });
      return;
    }
  }
  if (method === "POST" && segments[3] === "retry") {
    const updated = retryRun(database, id);
    events.publish({ type: "run.status_changed", at: nowIso(), data: { runId: id, status: updated.status } });
    sendJson(response, 200, updated);
    return;
  }
  if (method === "POST" && segments[3] === "cancel") {
    const session = database.prepare("SELECT session_id FROM opencode_sessions WHERE run_id = ?").get(id) as Row | undefined;
    const updated = cancelRun(database, id);
    if (session && context.openCode.abort) {
      try {
        await context.openCode.abort(String(session.session_id));
      } catch (error) {
        appendAudit(database, "api", undefined, "opencode.abort_failed_after_cancel", "run", id, {
          message: publicErrorMessage(error),
        });
      }
    }
    sendJson(response, 200, updated);
    return;
  }
  throw new HttpError(404, "RUN_ROUTE_NOT_FOUND", "Unknown run route");
}

async function handleApprovalsRoute(context: RouteContext, method: string, segments: string[], url: URL): Promise<void> {
  const { request, response, database, events } = context;
  const id = segments[2];
  if (method === "GET" && !id) {
    const approvals = listApprovals(database, url.searchParams.get("status") ?? undefined, clampInteger(url.searchParams.get("limit"), 100, 1, 500));
    const enriched = approvals.map((approval) => approvalDetails(database, approval));
    sendJson(response, 200, { approvals: enriched, items: enriched, count: enriched.length });
    return;
  }
  if (!id || method !== "POST" || !["approve", "reject"].includes(segments[3] ?? "")) {
    throw new HttpError(404, "APPROVAL_ROUTE_NOT_FOUND", "Unknown approval route");
  }
  const body = await readJson(request, context.maxRequestBytes);
  const decision = segments[3] === "approve" ? "approved" : "rejected";
  let decisionId = id;
  const existingApproval = getApproval(database, id);
  const existingDraft = existingApproval ? getDraft(database, existingApproval.draftId) : undefined;
  if (Object.hasOwn(body, "body") && !asString(body.body)) {
    throw new HttpError(400, "DRAFT_BODY_REQUIRED", "An approved reply draft cannot have an empty body");
  }
  const editedBody = asString(body.body);
  if (decision === "approved" && editedBody && existingDraft && editedBody !== existingDraft.body) {
    const revised = reviseDraft(database, existingDraft.id, editedBody);
    events.publish({ type: "draft.sync_queued", at: nowIso(), data: { draftId: revised.id, version: revised.version, invalidatedApprovalId: id } });
    sendJson(response, 202, {
      status: "syncing",
      sent: false,
      draft: revised,
      invalidatedApprovalId: id,
      message: "Draft changes are being synchronized to Outlook; approve the replacement after synchronization completes",
    });
    return;
  }
  const approval = decideApproval(database, decisionId, decision, asString(body.actor) || "local-user", asString(body.reason) || undefined);
  events.publish({ type: "approval.decided", at: nowIso(), data: { approvalId: decisionId, replacedApprovalId: decisionId === id ? undefined : id, status: approval.status } });
  sendJson(response, 200, approval);
}

async function handleDraftsRoute(context: RouteContext, method: string, segments: string[]): Promise<void> {
  const { request, response, database, events } = context;
  const id = segments[2];
  const draft = id ? getDraft(database, id) : undefined;
  if (!draft) throw new HttpError(404, "DRAFT_NOT_FOUND", `Draft not found: ${id}`);
  if (method === "POST" && segments[3] === "revise") {
    const body = await readJson(request, context.maxRequestBytes);
    const text = asString(body.body);
    if (!text) throw new HttpError(400, "DRAFT_BODY_REQUIRED", "Draft body is required");
    const updated = reviseDraft(database, id, text);
    events.publish({ type: "draft.updated", at: nowIso(), data: { draftId: id, version: updated.version } });
    sendJson(response, 200, updated);
    return;
  }
  if (method === "POST" && segments[3] === "request-send") {
    const body = await readJson(request, context.maxRequestBytes);
    const expectedVersion = body.expectedVersion === undefined ? undefined : clampInteger(body.expectedVersion, 0, 1, Number.MAX_SAFE_INTEGER);
    if (expectedVersion !== undefined && expectedVersion !== draft.version) {
      throw new HttpError(409, "DRAFT_VERSION_MISMATCH", `Expected draft version ${expectedVersion}, current version is ${draft.version}`);
    }
    if (!draft.outlookLocator || !draft.outlookContentHash) {
      throw new HttpError(409, "DRAFT_NOT_SYNCED", "Save and synchronize the draft in Outlook before requesting send approval");
    }
    const approval = requestSendApproval(database, id);
    events.publish({ type: "approval.created", at: nowIso(), data: { approvalId: approval.id, draftId: id } });
    sendJson(response, 201, { approval, sent: false, reason: asString(body.reason) || undefined });
    return;
  }
  if (method === "POST" && segments[3] === "save-to-outlook") {
    const commandId = enqueueConnectorCommand(database, "draft.create", {
      draftId: id,
      runId: draft.runId,
      mailId: draft.mailId,
      version: draft.version,
      body: draft.body,
      subject: draft.subject,
      replyMode: draft.replyMode,
      replyAll: draft.replyMode === "replyAll",
      locator: mailLocator(getMail(database, draft.mailId)),
      contentHash: draft.bodyHash,
    }, `draft-save:${id}:v${draft.version}`);
    sendJson(response, 202, { status: "queued", draftId: id, commandId, sent: false });
    return;
  }
  throw new HttpError(404, "DRAFT_ROUTE_NOT_FOUND", "Unknown draft route");
}

async function handleExternalCapabilityRoute(context: RouteContext, method: string, segments: string[]): Promise<void> {
  const { request, response, database } = context;
  const index = segments.indexOf("external-capabilities");
  const tail = segments.slice(index + 1);
  if (method === "POST" && tail[0] === "register") {
    const body = await readJson(request, context.maxRequestBytes);
    const id = asString(body.id);
    if (!id) throw new HttpError(400, "CAPABILITY_ID_REQUIRED", "Capability id is required");
    putSetting(database, `external-capability:${id}`, body);
    updateConnectorCheckpoint(database, `capability:${id}`, undefined, "connected", body);
    sendJson(response, 201, { ok: true, id, registeredAt: nowIso() });
    return;
  }
  if (method === "POST" && tail[1] === "heartbeat") {
    const id = tail[0];
    const body = await readJson(request, context.maxRequestBytes);
    updateConnectorCheckpoint(database, `capability:${id}`, asString(body.checkpoint) || undefined, "connected", body);
    sendJson(response, 200, { ok: true, id, acknowledgedAt: nowIso() });
    return;
  }
  throw new HttpError(404, "CAPABILITY_ROUTE_NOT_FOUND", "Unknown external capability route");
}

async function handleLegacyFacade(context: RouteContext, method: string, segments: string[]): Promise<void> {
  const { request, response, database } = context;
  const action = segments[2];
  if (method === "GET" && action === "queue") {
    sendJson(response, 200, { queue: listRuns(database, { limit: 500 }) });
    return;
  }
  if (method === "GET" && action === "folders") {
    const rows = database.prepare("SELECT DISTINCT folder FROM mail_items WHERE folder != '' ORDER BY folder").all() as Row[];
    sendJson(response, 200, { folders: rows.map((row) => String(row.folder)) });
    return;
  }
  if (method === "POST" && ["approve", "reject"].includes(action)) {
    const body = await readJson(request, context.maxRequestBytes);
    const id = asString(body.approvalId) || asString(body.id);
    const decision = action === "approve" ? "approved" : "rejected";
    sendJson(response, 200, decideApproval(database, id, decision, "win-console", asString(body.reason) || undefined));
    return;
  }
  if (method === "POST" && ["scan", "preview"].includes(action)) {
    const body = await readJson(request, context.maxRequestBytes);
    const ruleIds = asString(body.ruleId) ? [asString(body.ruleId)] : listRules(database).map((rule) => rule.id);
    const mode = action === "preview" || asBoolean(body.preview) ? "preview" : asBoolean(body.force) ? "force" : "baseline";
    sendJson(response, 200, { results: ruleIds.map((id) => scanRule(database, id, mode, clampInteger(body.limit, 500, 1, 5_000))) });
    return;
  }
  if (method === "POST" && action === "clear") {
    const body = await readJson(request, context.maxRequestBytes);
    const terminal = listRuns(database, { limit: 1_000 }).filter((run) => ["succeeded", "sent", "failed", "rejected", "cancelled"].includes(run.status));
    appendAudit(database, "win-console", undefined, "legacy.queue.clear", "legacy_queue", "completed", {
      visibleItemsArchived: terminal.length,
      request: body,
    });
    sendJson(response, 200, { ok: true, archivedFromLegacyView: terminal.length, auditDeleted: false });
    return;
  }
  throw new HttpError(404, "LEGACY_ROUTE_NOT_FOUND", "Unknown WinConsole compatibility route");
}

function ingestOneOrManyEvents(database: DatabaseSync, body: JsonObject, connectorId: string): ReturnType<typeof ingestMailEvent>[] {
  const rawEvents = Array.isArray(body.events) ? body.events : [body];
  return rawEvents.map((value, index) => {
    if (!isRecord(value)) throw new HttpError(400, "INVALID_EVENT", `events[${index}] must be an object`);
    const rawMail = isRecord(value.mail) ? value.mail : value;
    const mail = normalizeIncomingMail(rawMail, connectorId);
    if (!asString(mail.mailboxId) || !asString(mail.providerMessageId)) {
      throw new HttpError(400, "INVALID_MAIL", "mailboxId and providerMessageId are required");
    }
    const event: MailEventInput = {
      connectorId,
      eventId: asString(value.eventId) || asString(value.id) || sha256(`${connectorId}:${asString(mail.mailboxId)}:${asString(mail.providerMessageId)}:${asString(value.occurredAt)}`),
      eventType: asString(value.eventType) || "mail.received",
      occurredAt: asString(value.occurredAt) || undefined,
      mail,
      payload: isRecord(value.payload) ? value.payload : {},
      checkpoint: checkpointValue(value.checkpoint ?? body.checkpoint),
    };
    return ingestMailEvent(database, event);
  });
}

function publishIngestEvents(events: ServerEventHub, result: ReturnType<typeof ingestMailEvent>): void {
  events.publish({ type: "mail.received", at: nowIso(), data: { mailId: result.mail.id, duplicate: result.duplicate } });
  for (const run of result.runs) events.publish({ type: "run.created", at: nowIso(), data: { runId: run.id, mailId: run.mailId } });
}

function persistLegacyBundle(database: DatabaseSync, bundle: JsonObject, key: string): JsonObject {
  const existing = database.prepare(
    "SELECT * FROM legacy_mappings WHERE source_kind = 'mailflow.legacy-import/v1' AND legacy_id = ? AND target_kind = 'import'",
  ).get(key) as Row | undefined;
  if (existing) {
    return {
      importId: String(existing.target_id),
      duplicate: true,
      sourceHash: existing.source_hash ? String(existing.source_hash) : undefined,
      accepted: true,
    };
  }
  if (asString(bundle.format) && asString(bundle.format) !== "mailflow.legacy-import/v1") {
    throw new HttpError(400, "LEGACY_FORMAT_UNSUPPORTED", `Unsupported legacy bundle format: ${asString(bundle.format)}`);
  }
  const importId = newId("legacyimport");
  const sourceHash = asString(bundle.sourceHash) || sha256(JSON.stringify(bundle));
  const applied = {
    rules: 0,
    receipts: 0,
    queueItems: 0,
    checkpoints: 0,
    skipped: 0,
    errors: [] as JsonObject[],
  };

  for (const value of Array.isArray(bundle.rules) ? bundle.rules : []) {
    if (!isRecord(value) || !isRecord(value.definition)) {
      applied.errors.push({ kind: "rule", message: "Legacy rule item has no definition" });
      continue;
    }
    const legacyId = asString(value.legacyId) || asString(value.newId) || newId("legacyrule");
    const newRuleId = asString(value.newId) || asString(value.definition.id) || `legacy-${sha256(legacyId).slice(0, 24)}`;
    if (legacyMappingExists(database, "win-console.rule", legacyId, "rule")) {
      applied.skipped += 1;
      continue;
    }
    try {
      const saved = saveRule(database, value.definition as unknown as RuleDefinition, newRuleId);
      insertLegacyMapping(database, "win-console.rule", legacyId, "rule", saved.id, sourceHash, value);
      applied.rules += 1;
    } catch (error) {
      applied.errors.push({ kind: "rule", legacyId, message: publicErrorMessage(error) });
    }
  }

  for (const value of Array.isArray(bundle.receipts) ? bundle.receipts : []) {
    if (!isRecord(value)) continue;
    const ruleId = asString(value.newRuleId);
    const entryId = asString(value.legacyEntryId);
    if (!ruleId || !entryId) {
      applied.errors.push({ kind: "receipt", message: "Legacy receipt has no newRuleId or legacyEntryId" });
      continue;
    }
    const receiptKey = `${ruleId}:${entryId}`;
    if (insertLegacyMapping(database, "win-console.processed", receiptKey, "workflow_receipt", asString(value.dedupeKey) || receiptKey, sourceHash, value)) {
      applied.receipts += 1;
    } else {
      applied.skipped += 1;
    }
  }

  for (const value of Array.isArray(bundle.queueItems) ? bundle.queueItems : []) {
    if (!isRecord(value)) continue;
    const legacyQueueId = asString(value.legacyQueueId) || asString(value.newId) || newId("legacyqueue");
    if (legacyMappingExists(database, "win-console.queue", legacyQueueId, "workflow_run")) {
      applied.skipped += 1;
      continue;
    }
    try {
      const runId = materializeLegacyQueueItem(database, value, sourceHash);
      insertLegacyMapping(database, "win-console.queue", legacyQueueId, "workflow_run", runId, sourceHash, value);
      applied.queueItems += 1;
    } catch (error) {
      applied.errors.push({ kind: "queue", legacyQueueId, message: publicErrorMessage(error) });
    }
  }

  if (isRecord(bundle.checkpoints)) {
    for (const [checkpointId, checkpoint] of Object.entries(bundle.checkpoints)) {
      const serialized = typeof checkpoint === "string" ? checkpoint : JSON.stringify(checkpoint);
      updateConnectorCheckpoint(database, `legacy:${checkpointId}`, serialized, "imported", {
        source: "win-console",
        sourceHash,
      });
      applied.checkpoints += 1;
    }
    putSetting(database, `legacy-checkpoints:${sourceHash}`, bundle.checkpoints);
  }

  database.prepare(
    `INSERT INTO legacy_mappings(id, source_kind, legacy_id, target_kind, target_id, source_hash, raw_json, imported_at)
     VALUES (?, 'mailflow.legacy-import/v1', ?, 'import', ?, ?, ?, ?)`,
  ).run(newId("mapping"), key, importId, sourceHash, JSON.stringify(bundle), nowIso());
  appendAudit(database, "legacy-importer", undefined, "legacy.bundle.imported", "legacy_import", importId, {
    schema: asString(bundle.format) || asString(bundle.schema) || asString(bundle.kind) || "mailflow.legacy-import/v1",
    sourceHash,
    applied,
    counts: {
      rules: Array.isArray(bundle.rules) ? bundle.rules.length : 0,
      receipts: Array.isArray(bundle.receipts) ? bundle.receipts.length : 0,
      queueItems: Array.isArray(bundle.queueItems) ? bundle.queueItems.length : 0,
      checkpoints: Array.isArray(bundle.checkpoints) ? bundle.checkpoints.length : 0,
      issues: Array.isArray(bundle.issues) ? bundle.issues.length : 0,
    },
  });
  return {
    importId,
    duplicate: false,
    accepted: true,
    staged: false,
    applied,
    persisted: { legacyMappings: 1 + applied.rules + applied.receipts + applied.queueItems, auditEntries: 1 },
    sourceHash,
  };
}

function materializeLegacyQueueItem(database: DatabaseSync, item: JsonObject, sourceHash: string): string {
  const raw = isRecord(item.raw) ? item.raw : {};
  const legacyQueueId = asString(item.legacyQueueId) || asString(item.newId) || newId("legacyqueue");
  const entryId = asString(item.legacyEntryId) || asString(raw.entryId) || `queue:${legacyQueueId}`;
  const mail = upsertMail(database, {
    mailboxId: "legacy-win-console",
    providerMessageId: `legacy:${entryId}`,
    entryId,
    folder: asString(raw.folder),
    subject: asString(raw.subject) || asString(item.ruleName) || "Imported WinConsole mail",
    fromName: asString(raw.fromName) || asString(raw.from),
    fromAddress: asString(raw.fromAddress),
    receivedAt: validDateString(asString(item.createdAt)) || nowIso(),
    unread: false,
    body: asString(raw.body),
    raw: { legacyQueueItem: item },
  });
  const requestedStatus = asString(item.status);
  const allowedStatuses = new Set(["awaiting_approval", "send_unknown", "succeeded", "sent", "rejected", "failed"]);
  const status = allowedStatuses.has(requestedStatus) ? requestedStatus : "failed";
  const ruleId = asString(item.newRuleId) || undefined;
  const rule = ruleId ? getRule(database, ruleId) : undefined;
  const actionKind = status === "awaiting_approval" || item.draft !== undefined ? "ai-review-reply" : "trigger-session";
  const runId = asString(item.newId) || `run_legacy_${sha256(`${sourceHash}:${legacyQueueId}`).slice(0, 24)}`;
  const timestamp = validDateString(asString(item.createdAt)) || nowIso();
  database.prepare(
    `INSERT OR IGNORE INTO workflow_runs(
       id, idempotency_key, mail_id, rule_id, rule_version_id, action_kind, status, source, input_json,
       result_json, error_message, created_at, updated_at, completed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'legacy-import', ?, ?, ?, ?, ?, ?)`,
  ).run(
    runId,
    `legacy-queue:${sourceHash}:${legacyQueueId}`,
    mail.id,
    rule?.id ?? null,
    rule?.versionId ?? null,
    actionKind,
    status,
    JSON.stringify({ legacyQueueItem: item }),
    JSON.stringify({ imported: true, automaticRetryAllowed: item.automaticRetryAllowed === true }),
    legacyErrorText(item.error),
    timestamp,
    validDateString(asString(item.updatedAt)) || timestamp,
    validDateString(asString(item.completedAt)) || (["succeeded", "sent", "rejected", "failed"].includes(status) ? timestamp : null),
  );

  const sessionId = asString(item.sessionId);
  if (sessionId) {
    const sessionTimestamp = nowIso();
    database.prepare(
      `INSERT OR IGNORE INTO opencode_sessions(
         id, run_id, session_id, strategy, stable_marker, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'pinned-session', ?, ?, ?, ?)`,
    ).run(newId("ocsession"), runId, sessionId, `legacy-queue:${legacyQueueId}`, status, sessionTimestamp, sessionTimestamp);
  }

  const draftBody = legacyDraftBody(item.draft);
  if (draftBody !== undefined) {
    const run = getRun(database, runId)!;
    const draft = createDraft(database, run, draftBody, {
      subject: asString(raw.subject),
      replyMode: asString(raw.replyMode) === "replyAll" ? "replyAll" : "reply",
    });
    if (status === "awaiting_approval") {
      enqueueConnectorCommand(database, "draft.create", {
        draftId: draft.id,
        runId: run.id,
        mailId: mail.id,
        version: draft.version,
        subject: draft.subject,
        body: draft.body,
        replyMode: draft.replyMode,
        replyAll: draft.replyMode === "replyAll",
        locator: mailLocator(mail),
        contentHash: draft.bodyHash,
        requestApprovalOnComplete: true,
      }, `legacy-draft-create:${draft.id}:v${draft.version}`);
    } else {
      database.prepare("UPDATE drafts SET status = ?, updated_at = ? WHERE id = ?").run(status, nowIso(), draft.id);
    }
  }
  if (status === "send_unknown") {
    appendAudit(database, "legacy-importer", undefined, "send.reconciliation_required", "run", runId, {
      automaticRetryAllowed: false,
      legacyQueueId,
    });
  }
  return runId;
}

function insertLegacyMapping(
  database: DatabaseSync,
  sourceKind: string,
  legacyId: string,
  targetKind: string,
  targetId: string,
  sourceHash: string,
  raw: JsonObject,
): boolean {
  const result = database.prepare(
    `INSERT OR IGNORE INTO legacy_mappings(
       id, source_kind, legacy_id, target_kind, target_id, source_hash, raw_json, imported_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(newId("mapping"), sourceKind, legacyId, targetKind, targetId, sourceHash, JSON.stringify(raw), nowIso());
  return result.changes === 1;
}

function legacyMappingExists(database: DatabaseSync, sourceKind: string, legacyId: string, targetKind: string): boolean {
  return Boolean(database.prepare(
    "SELECT 1 FROM legacy_mappings WHERE source_kind = ? AND legacy_id = ? AND target_kind = ?",
  ).get(sourceKind, legacyId, targetKind));
}

function legacyDraftBody(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  return asString(value.body) || asString(value.bodyText) || asString(value.text) || asString(value.draft) || undefined;
}

function legacyErrorText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return null;
  return asString(value.message) || JSON.stringify(value);
}

function validDateString(value: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function runDetails(database: DatabaseSync, run: WorkflowRun): JsonObject {
  const session = database.prepare("SELECT * FROM opencode_sessions WHERE run_id = ?").get(run.id) as Row | undefined;
  const drafts = database.prepare("SELECT * FROM drafts WHERE run_id = ? ORDER BY version DESC").all(run.id) as Row[];
  const approvals = database.prepare("SELECT * FROM approvals WHERE run_id = ? ORDER BY requested_at DESC").all(run.id) as Row[];
  return {
    ...run,
    mail: getMail(database, run.mailId),
    opencodeSession: session ? {
      sessionId: String(session.session_id),
      messageId: session.message_id ? String(session.message_id) : undefined,
      strategy: String(session.strategy),
      status: String(session.status),
      promptSentAt: session.prompt_sent_at ? String(session.prompt_sent_at) : undefined,
    } : undefined,
    drafts: drafts.map((row) => getDraft(database, String(row.id))),
    approvals: approvals.map((row) => getApproval(database, String(row.id))),
  };
}

function runSummary(database: DatabaseSync, run: WorkflowRun): JsonObject {
  const mail = getMail(database, run.mailId);
  const session = database.prepare("SELECT session_id FROM opencode_sessions WHERE run_id = ?").get(run.id) as Row | undefined;
  const rule = run.ruleId ? getRule(database, run.ruleId) : undefined;
  return {
    ...run,
    subject: mail?.subject,
    from: mail?.fromAddress,
    ruleName: rule?.name,
    sessionId: session ? String(session.session_id) : undefined,
  };
}

function approvalDetails(database: DatabaseSync, approval: NonNullable<ReturnType<typeof getApproval>>): JsonObject {
  const draft = getDraft(database, approval.draftId);
  const mail = draft ? getMail(database, draft.mailId) : undefined;
  return {
    ...approval,
    draft: draft?.body,
    body: draft?.body,
    draftVersion: draft?.version,
    subject: draft?.subject || mail?.subject,
    to: mail?.fromAddress,
    mailFrom: mail?.fromAddress,
  };
}

function ruleForApi(rule: NonNullable<ReturnType<typeof getRule>>): JsonObject {
  return {
    ...rule.definition,
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    version: rule.version,
    versionId: rule.versionId,
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
  };
}

function resolveMail(database: DatabaseSync, id: string): ReturnType<typeof getMail> {
  const direct = getMail(database, id);
  if (direct) return direct;
  const row = database.prepare("SELECT id FROM mail_items WHERE entry_id = ? ORDER BY updated_at DESC LIMIT 1").get(id) as Row | undefined;
  return row ? getMail(database, String(row.id)) : undefined;
}

function attachmentList(mail: NonNullable<ReturnType<typeof getMail>>): Array<JsonObject & { id: string; attachmentId: string }> {
  return mail.attachments.map((attachment, index) => {
    const id = attachment.id || sha256(`${mail.id}\n${index}\n${attachment.name}\n${attachment.size ?? ""}`).slice(0, 32);
    return { ...attachment, id, attachmentId: id, mailId: mail.id };
  });
}

function normalizeIncomingMail(raw: JsonObject, connectorId: string): MailEventInput["mail"] {
  const locator = isRecord(raw.locator) ? raw.locator : {};
  const entryId = asString(raw.entryId) || asString(locator.entryId);
  const storeId = asString(raw.storeId) || asString(locator.storeId);
  const providerMessageId = asString(raw.providerMessageId) || asString(raw.internetMessageId) ||
    (entryId ? `outlook:${storeId}:${entryId}` : "");
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments.filter(isRecord).map((item, offset) => ({
      id: asString(item.id) || (typeof item.index === "number" ? String(item.index) : String(offset + 1)),
      name: asString(item.name) || `attachment-${offset + 1}`,
      mimeType: asString(item.mimeType) || undefined,
      size: typeof item.size === "number" ? item.size : undefined,
      inline: typeof item.inline === "boolean" ? item.inline : undefined,
      contentId: asString(item.contentId) || undefined,
      index: typeof item.index === "number" ? item.index : offset + 1,
    }))
    : [];
  return {
    id: asString(raw.id) || undefined,
    mailboxId: asString(raw.mailboxId) || connectorId,
    providerMessageId,
    conversationId: asString(raw.conversationId) || undefined,
    storeId: storeId || undefined,
    entryId: entryId || undefined,
    folder: asString(raw.folder) || asString(raw.folderPath) || asString(locator.folderPath),
    subject: asString(raw.subject),
    fromName: asString(raw.fromName) || asString(raw.senderName),
    fromAddress: asString(raw.fromAddress) || asString(raw.senderAddress),
    receivedAt: asString(raw.receivedAt) || undefined,
    unread: raw.unread !== false,
    body: asString(raw.body),
    attachments,
    raw,
  };
}

function mailLocator(mail: ReturnType<typeof getMail>): JsonObject | undefined {
  if (!mail?.entryId) return undefined;
  return { entryId: mail.entryId, storeId: mail.storeId, folderPath: mail.folder };
}

function checkpointValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return isRecord(value) ? JSON.stringify(value) : undefined;
}

function toConnectorCommand(command: JsonObject): JsonObject {
  const kind = asString(command.kind);
  const type = kind === "draft.create" ? "draft.create-reply" : kind;
  return {
    commandId: asString(command.id),
    type,
    arguments: isRecord(command.payload) ? command.payload : {},
    leaseExpiresAt: command.leaseExpiresAt,
  };
}

function connectorErrorMessage(value: unknown): string {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return "";
  const code = asString(value.code);
  const message = asString(value.message);
  return code && message ? `${code}: ${message}` : message || code;
}

function mapCheckpoint(row: Row): JsonObject {
  return {
    connectorId: String(row.connector_id),
    checkpoint: row.checkpoint ? String(row.checkpoint) : undefined,
    status: String(row.status),
    details: parseJson(row.details_json, {}),
    lastSeenAt: String(row.last_seen_at),
  };
}

function putSetting(database: DatabaseSync, key: string, value: JsonObject): void {
  database.prepare(
    `INSERT INTO settings(key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), nowIso());
}

async function readJson(request: IncomingMessage, maximum: number): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const raw of request) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    size += chunk.byteLength;
    if (size > maximum) throw new HttpError(413, "REQUEST_TOO_LARGE", `JSON body exceeds ${maximum} bytes`);
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const contentType = String(request.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLocaleLowerCase();
  if (contentType !== "application/json" && !/^application\/[a-z0-9.+-]+\+json$/u.test(contentType)) {
    throw new HttpError(415, "JSON_CONTENT_TYPE_REQUIRED", "Request Content-Type must be application/json");
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isRecord(value)) throw new Error("body is not an object");
    return value;
  } catch (error) {
    throw new HttpError(400, "INVALID_JSON", "Request body must be a JSON object", error);
  }
}

function checkpointHealth(row: Row | undefined, ttlMs: number): JsonObject {
  if (!row) return { ok: false, status: "not_connected" };
  const lastSeenAt = String(row.last_seen_at);
  const ageMs = Date.now() - Date.parse(lastSeenAt);
  const reported = String(row.status).toLocaleLowerCase();
  const reportedOnline = ["connected", "online", "ok", "healthy"].includes(reported);
  const fresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= ttlMs;
  return {
    ok: reportedOnline && fresh,
    status: !reportedOnline ? reported : fresh ? "connected" : "stale",
    reportedStatus: reported,
    lastSeenAt,
    ageMs: Number.isFinite(ageMs) ? ageMs : undefined,
    heartbeatTtlMs: ttlMs,
  };
}

function latestOutlookCheckpoint(database: DatabaseSync): Row | undefined {
  return database.prepare(
    `SELECT * FROM connector_checkpoints
      WHERE connector_id NOT LIKE 'capability:%' AND connector_id NOT LIKE 'legacy:%'
      ORDER BY last_seen_at DESC LIMIT 1`,
  ).get() as Row | undefined;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.byteLength,
  });
  response.end(payload);
}

function sendError(response: ServerResponse, error: unknown): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  const mapped = mapError(error);
  sendJson(response, mapped.status, {
    detail: mapped.message,
    error: { code: mapped.code, message: mapped.message, status: mapped.status },
  });
}

function staticFileName(pathname: string): "index.html" | "app.js" | "styles.css" | undefined {
  if (pathname === "/" || pathname === "/index.html" || pathname === "/winconsole-panel") return "index.html";
  if (pathname === "/app.js") return "app.js";
  if (pathname === "/styles.css") return "styles.css";
  return undefined;
}

function serveStatic(
  response: ServerResponse,
  method: string,
  publicDirectory: string | undefined,
  filename: "index.html" | "app.js" | "styles.css",
): void {
  if (!publicDirectory) throw new HttpError(404, "UI_NOT_INSTALLED", "Mailflow management UI assets were not found");
  const path = resolve(publicDirectory, filename);
  if (!existsSync(path)) throw new HttpError(404, "UI_ASSET_NOT_FOUND", `UI asset was not found: ${filename}`);
  const payload = readFileSync(path);
  const contentType = filename.endsWith(".html")
    ? "text/html; charset=utf-8"
    : filename.endsWith(".js")
      ? "text/javascript; charset=utf-8"
      : "text/css; charset=utf-8";
  response.writeHead(200, {
    "content-type": contentType,
    "content-length": payload.byteLength,
    "cache-control": filename === "index.html" ? "no-cache" : "public, max-age=300",
    "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
  });
  response.end(method === "HEAD" ? undefined : payload);
}

function findPublicDirectory(): string | undefined {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), "public"),
    resolve(moduleDirectory, "../../public"),
    resolve(moduleDirectory, "../../../public"),
  ];
  return candidates.find((candidate) => existsSync(resolve(candidate, "index.html")));
}

function mapError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  const message = publicErrorMessage(error);
  if (/not found/iu.test(message)) return new HttpError(404, "NOT_FOUND", message, error);
  if (/already|mismatch|changed|cannot be retried|cannot reconcile|invalid run transition/iu.test(message)) {
    return new HttpError(409, "CONFLICT", message, error);
  }
  if (/required|invalid|unsupported|must|cannot use/iu.test(message)) return new HttpError(400, "INVALID_REQUEST", message, error);
  return new HttpError(500, "INTERNAL_ERROR", message, error);
}

function publicErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected Mailflow error";
}

function assertAuthorized(request: IncomingMessage, expected: string | undefined): void {
  if (!expected) return;
  const authorization = request.headers.authorization;
  const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  const connectorHeader = asString(request.headers["x-mailflow-connector-token"]);
  if (!safeEqual(bearer || connectorHeader, expected)) throw new HttpError(401, "UNAUTHORIZED", "A valid Mailflow token is required");
}

function safeEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function normalizeToken(value: string | undefined): string | undefined {
  const token = value?.trim();
  if (!token) return undefined;
  if (/[\r\n]/u.test(token)) throw new Error("Mailflow tokens cannot contain newlines");
  return token;
}

function assertProductionToken(name: "apiToken" | "connectorToken", token: string): void {
  if (Buffer.byteLength(token, "utf8") < 32) {
    throw new Error(`Mailflow ${name} must contain at least 32 UTF-8 bytes`);
  }
  const normalized = token.toLocaleLowerCase("en-US");
  if (
    normalized.startsWith("replace-")
    || normalized === "changeme"
    || normalized === "change-me"
    || normalized === "your-token"
    || (normalized.startsWith("<") && normalized.endsWith(">"))
  ) {
    throw new Error(`Mailflow ${name} is a public placeholder; generate a random token with \`mailflow init\``);
  }
}

function isLoopback(host: string): boolean {
  const normalized = host.toLocaleLowerCase().replace(/^\[|\]$/gu, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized.endsWith(".localhost");
}

function decodePathPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch (error) {
    throw new HttpError(400, "INVALID_PATH", "URL path contains invalid encoding", error);
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
  }
}
