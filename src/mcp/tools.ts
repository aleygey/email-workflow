import { CoreClientError, type MailflowCoreClient } from "./core-client.js";

export interface McpToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface MailflowCoreApi {
  searchMails(input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  getMail(mailId: string, input?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  listAttachments(mailId: string, signal?: AbortSignal): Promise<unknown>;
  exportAttachment(
    mailId: string,
    attachmentId: string,
    input?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
  createReplyDraft(mailId: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  getRun(runId: string, signal?: AbortSignal): Promise<unknown>;
  requestSend(draftId: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

const stringId = { type: "string", minLength: 1, maxLength: 512 } as const;

export const MAILFLOW_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "mail_search",
    title: "Search mail",
    description: "Search mail snapshots in folders allowed by Mailflow policy. Returns opaque mail IDs.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 2_000 },
        folder: { type: "string", maxLength: 2_000 },
        fromContains: { type: "string", maxLength: 2_000 },
        subjectContains: { type: "string", maxLength: 2_000 },
        unreadOnly: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "mail_get",
    title: "Read mail",
    description: "Read the policy-filtered snapshot for an opaque mail ID.",
    inputSchema: {
      type: "object",
      properties: { mailId: stringId, thread: { type: "boolean", default: false } },
      required: ["mailId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "mail_list_attachments",
    title: "List attachments",
    description: "List safe attachment metadata without opening or exporting attachment bytes.",
    inputSchema: {
      type: "object",
      properties: { mailId: stringId },
      required: ["mailId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "mail_export_attachment",
    title: "Export attachment",
    description:
      "Request one attachment be exported through the Core attachment broker into its isolated exchange area.",
    inputSchema: {
      type: "object",
      properties: {
        mailId: stringId,
        attachmentId: stringId,
        purpose: { type: "string", maxLength: 2_000 },
        workspace: { type: "string", maxLength: 2_000 },
      },
      required: ["mailId", "attachmentId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "mail_create_reply_draft",
    title: "Create reply draft",
    description: "Create or update an Outlook reply draft. This never sends the message.",
    inputSchema: {
      type: "object",
      properties: {
        mailId: stringId,
        body: { type: "string", minLength: 1, maxLength: 1_000_000 },
        subject: { type: "string", maxLength: 998 },
        replyMode: { type: "string", enum: ["reply", "replyAll"], default: "reply" },
        runId: stringId,
      },
      required: ["mailId", "body"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "mail_get_run",
    title: "Get workflow run",
    description: "Read a Mailflow run, including its OpenCode session and approval state.",
    inputSchema: {
      type: "object",
      properties: { runId: stringId },
      required: ["runId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "mail_request_send",
    title: "Request approval to send",
    description:
      "Create a human send-approval request for a draft. This tool cannot send a message directly.",
    inputSchema: {
      type: "object",
      properties: {
        draftId: stringId,
        reason: { type: "string", maxLength: 4_000 },
        expectedVersion: { type: "integer", minimum: 1 },
      },
      required: ["draftId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "outlook_search",
    title: "Search Outlook (legacy alias)",
    description: "Compatibility alias for mail_search. New prompts should use mail_search.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        folder: { type: "string" },
        fromContains: { type: "string" },
        subjectContains: { type: "string" },
        unreadOnly: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "outlook_read",
    title: "Read Outlook message (legacy alias)",
    description:
      "Compatibility alias for mail_get. Accepts opaqueMailId/mailId or legacy entryId; folder + subjectContains is also supported.",
    inputSchema: {
      type: "object",
      properties: {
        opaqueMailId: stringId,
        mailId: stringId,
        entryId: stringId,
        folder: { type: "string" },
        subjectContains: { type: "string" },
        thread: { type: "boolean" },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "outlook_attachments",
    title: "Outlook attachments (legacy alias)",
    description:
      "Compatibility alias for attachment listing/export. Export occurs only when export=true or attachmentId is supplied.",
    inputSchema: {
      type: "object",
      properties: {
        opaqueMailId: stringId,
        mailId: stringId,
        entryId: stringId,
        folder: { type: "string" },
        subjectContains: { type: "string" },
        attachmentId: stringId,
        export: { type: "boolean", default: false },
        purpose: { type: "string" },
        workspace: { type: "string" },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
] as const;

export class MailflowToolExecutor {
  constructor(private readonly core: MailflowCoreApi) {}

  listTools(): McpToolDefinition[] {
    return MAILFLOW_TOOLS.map((tool) => ({ ...tool }));
  }

  async callTool(name: string, rawArguments: unknown, signal?: AbortSignal): Promise<McpToolResult> {
    try {
      const input = asObject(rawArguments);
      let value: unknown;
      switch (name) {
        case "mail_search":
          value = addOpaqueMailIds(await this.core.searchMails(input, signal));
          break;
        case "mail_get":
          value = await this.core.getMail(readId(input, ["mailId"]), input, signal);
          break;
        case "mail_list_attachments":
          value = await this.core.listAttachments(readId(input, ["mailId"]), signal);
          break;
        case "mail_export_attachment":
          value = await this.core.exportAttachment(
            readId(input, ["mailId"]),
            readId(input, ["attachmentId"]),
            input,
            signal,
          );
          break;
        case "mail_create_reply_draft":
          value = await this.core.createReplyDraft(readId(input, ["mailId"]), input, signal);
          break;
        case "mail_get_run":
          value = await this.core.getRun(readId(input, ["runId"]), signal);
          break;
        case "mail_request_send":
          value = await this.core.requestSend(readId(input, ["draftId"]), input, signal);
          break;
        case "outlook_search":
          value = addOpaqueMailIds(await this.core.searchMails(normalizeLegacySearch(input), signal));
          break;
        case "outlook_read": {
          const mailId = await this.resolveLegacyMailId(input, signal);
          value = addOpaqueMailIds(await this.core.getMail(mailId, input, signal), mailId);
          break;
        }
        case "outlook_attachments": {
          const mailId = await this.resolveLegacyMailId(input, signal);
          value = await this.callLegacyAttachments(mailId, input, signal);
          break;
        }
        default:
          return toolError("UNKNOWN_TOOL", `Unknown tool: ${name}`, false);
      }
      return toolSuccess(sanitizeCoreResult(value, name.startsWith("outlook_")));
    } catch (error) {
      if (error instanceof CoreClientError) return toolError(error.code, error.message, error.retryable);
      if (error instanceof ToolArgumentError) return toolError("INVALID_ARGUMENT", error.message, false);
      return toolError("TOOL_FAILED", "The mail tool failed without exposing sensitive details", false);
    }
  }

  private async resolveLegacyMailId(input: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const direct = firstString(input, ["opaqueMailId", "mailId", "id", "entryId"]);
    if (direct) return direct;
    const subject = firstString(input, ["subjectContains", "subject"]);
    const folder = firstString(input, ["folder"]);
    if (!subject && !folder) {
      throw new ToolArgumentError(
        "Expected opaqueMailId, mailId, entryId, or a legacy folder/subjectContains lookup",
      );
    }
    const found = await this.core.searchMails({ subjectContains: subject, folder, limit: 1 }, signal);
    const mailId = extractFirstMailId(found);
    if (!mailId) throw new CoreClientError("CORE_NOT_FOUND", "No mail matched the legacy lookup");
    return mailId;
  }

  private async callLegacyAttachments(
    mailId: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const attachmentId = firstString(input, ["attachmentId", "id"]);
    const shouldExport = input.export === true || Boolean(attachmentId);
    if (attachmentId) {
      return addOpaqueMailIds(await this.core.exportAttachment(mailId, attachmentId, input, signal), mailId);
    }
    const listed = await this.core.listAttachments(mailId, signal);
    if (!shouldExport) return addOpaqueMailIds(listed, mailId);
    const attachments = extractAttachmentIds(listed);
    if (attachments.length > 20) {
      throw new ToolArgumentError("Legacy bulk export is limited to 20 attachments per call");
    }
    const exported = [];
    for (const id of attachments) {
      exported.push(await this.core.exportAttachment(mailId, id, input, signal));
    }
    return { opaqueMailId: mailId, attachments: addOpaqueMailIds(listed, mailId), exported };
  }
}

function asObject(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolArgumentError("Tool arguments must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function readId(input: Record<string, unknown>, keys: string[]): string {
  const value = firstString(input, keys);
  if (!value) throw new ToolArgumentError(`${keys[0]} is required`);
  if (value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new ToolArgumentError(`${keys[0]} is invalid or too long`);
  }
  return value;
}

function firstString(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function normalizeLegacySearch(input: Record<string, unknown>): Record<string, unknown> {
  return {
    query: firstString(input, ["query", "text"]),
    folder: firstString(input, ["folder"]),
    fromContains: firstString(input, ["fromContains", "from", "sender"]),
    subjectContains: firstString(input, ["subjectContains", "subject"]),
    unreadOnly: typeof input.unreadOnly === "boolean" ? input.unreadOnly : undefined,
    limit: input.limit,
  };
}

function extractFirstMailId(value: unknown): string | undefined {
  const candidates = Array.isArray(value)
    ? value
    : isRecord(value)
      ? firstArray(value, ["items", "mails", "results", "data"])
      : [];
  const first = candidates[0];
  if (!isRecord(first)) return undefined;
  return firstString(first, ["opaqueMailId", "mailId", "id"]);
}

function extractAttachmentIds(value: unknown): string[] {
  const candidates = Array.isArray(value)
    ? value
    : isRecord(value)
      ? firstArray(value, ["attachments", "items", "results", "data"])
      : [];
  return candidates
    .map((item) => (isRecord(item) ? firstString(item, ["attachmentId", "id"]) : undefined))
    .filter((item): item is string => Boolean(item));
}

function firstArray(value: Record<string, unknown>, keys: string[]): unknown[] {
  for (const key of keys) if (Array.isArray(value[key])) return value[key] as unknown[];
  return [];
}

function addOpaqueMailIds(value: unknown, fallback?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => addOpaqueMailIds(item, fallback));
  if (!isRecord(value)) return value;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = Array.isArray(item) ? item.map((child) => addOpaqueMailIds(child, fallback)) : item;
  }
  // Attachment objects also have an `id`; when the caller already knows the
  // parent mail ID, prefer that parent ID over an attachment ID.
  const mailId = firstString(value, ["opaqueMailId", "mailId"]) ?? fallback ?? firstString(value, ["id"]);
  if (mailId && output.opaqueMailId === undefined) output.opaqueMailId = mailId;
  return output;
}

/**
 * The Core stores provider locators for its connector, but those locators are
 * not model capabilities. Strip them at the MCP trust boundary. Legacy aliases
 * retain an `entryId` field containing the opaque ID so old prompt chains can
 * pass it back without receiving a replayable Outlook EntryID.
 */
function sanitizeCoreResult(value: unknown, legacyAlias: boolean, inheritedMailId?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeCoreResult(item, legacyAlias, inheritedMailId));
  if (!isRecord(value)) return value;
  const ownMailId = firstString(value, ["opaqueMailId", "mailId"]) ?? inheritedMailId;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const normalized = key.toLowerCase();
    if (
      normalized === "raw" ||
      normalized === "storeid" ||
      normalized === "providermessageid" ||
      normalized === "internetmessageid" ||
      normalized === "graphtoken" ||
      normalized === "accesstoken" ||
      normalized === "refreshtoken" ||
      normalized === "authorization" ||
      normalized === "password" ||
      normalized === "secret"
    ) {
      continue;
    }
    if (normalized === "entryid" || normalized === "legacyentryid") {
      if (legacyAlias && ownMailId) output[key] = ownMailId;
      continue;
    }
    output[key] = sanitizeCoreResult(item, legacyAlias, ownMailId);
  }
  return output;
}

function toolSuccess(value: unknown): McpToolResult {
  const normalized = isRecord(value) ? value : { result: value };
  return {
    content: [{ type: "text", text: JSON.stringify(value ?? null, null, 2) }],
    structuredContent: normalized,
  };
}

function toolError(code: string, message: string, retryable: boolean): McpToolResult {
  const error = { code, message, retryable };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error }) }],
    structuredContent: { error },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

class ToolArgumentError extends Error {}

// Compile-time guarantee that the concrete client still satisfies the tool facade.
const _coreClientTypeCheck: MailflowCoreApi | undefined = undefined as MailflowCoreClient | undefined;
void _coreClientTypeCheck;
