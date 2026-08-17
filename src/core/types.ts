export type JsonObject = Record<string, unknown>;

export type SessionStrategy = "per-message" | "per-conversation" | "pinned-session";
export type RuleActionKind = "notify" | "trigger-session" | "ai-review-reply";
export type RunStatus =
  | "baseline"
  | "queued"
  | "dispatching"
  | "running"
  | "retry_wait"
  | "awaiting_approval"
  | "approved"
  | "sending"
  | "send_unknown"
  | "sent"
  | "succeeded"
  | "rejected"
  | "failed"
  | "dead_letter"
  | "cancelled";

export interface AttachmentMetadata {
  id?: string;
  name: string;
  mimeType?: string;
  size?: number;
  inline?: boolean;
  contentId?: string;
}

export interface MailInput {
  id?: string;
  mailboxId: string;
  providerMessageId: string;
  conversationId?: string;
  storeId?: string;
  entryId?: string;
  folder?: string;
  subject?: string;
  fromName?: string;
  fromAddress?: string;
  receivedAt?: string;
  unread?: boolean;
  body?: string;
  attachments?: AttachmentMetadata[];
  raw?: JsonObject;
}

export interface StoredMail {
  id: string;
  mailboxId: string;
  providerMessageId: string;
  conversationId?: string;
  storeId?: string;
  entryId?: string;
  folder: string;
  subject: string;
  fromName: string;
  fromAddress: string;
  receivedAt: string;
  unread: boolean;
  body: string;
  attachments: AttachmentMetadata[];
  raw: JsonObject;
  createdAt: string;
  updatedAt: string;
}

export interface MailEventInput {
  connectorId: string;
  eventId: string;
  eventType?: string;
  occurredAt?: string;
  mail: MailInput;
  payload?: JsonObject;
  checkpoint?: string;
}

export interface RuleMatchDefinition {
  fromContains?: string;
  subjectContains?: string;
  subjectRegex?: string;
  regex?: string;
  unreadOnly?: boolean;
}

export interface RuleIncludeDefinition {
  subject?: boolean;
  from?: boolean;
  receivedAt?: boolean;
  body?: boolean;
  attachments?: "none" | "metadata-only" | "content" | boolean;
}

export interface RuleActionDefinition {
  kind: RuleActionKind;
  workspace?: string;
  sessionStrategy?: SessionStrategy;
  pinnedSessionId?: string;
  prompt?: string;
  promptTemplate?: string;
  renderer?: "secure-envelope-v1" | "legacy-placeholder-v1";
  model?: string | { providerID?: string; modelID?: string };
  agent?: string;
  permissionProfile?: string;
  replyMode?: "reply" | "replyAll";
}

export interface RuleDefinition {
  id?: string;
  name: string;
  enabled?: boolean;
  source?: {
    mailbox?: string;
    folders?: string[];
  };
  folder?: string;
  match?: RuleMatchDefinition;
  action: RuleActionDefinition | RuleActionKind | string;
  prompt?: string;
  workspace?: string;
  sessionId?: string;
  include?: RuleIncludeDefinition;
  policy?: {
    permissionProfile?: string;
    reply?: "forbidden" | "approval-required";
  };
  limits?: {
    maxRunsPerHour?: number;
    maxBodyBytes?: number;
    maxAttachmentBytes?: number;
  };
  metadata?: JsonObject;
}

export interface StoredRule {
  id: string;
  name: string;
  enabled: boolean;
  version: number;
  versionId: string;
  definition: RuleDefinition;
  createdAt: string;
  updatedAt: string;
}

export interface NormalizedRuleAction {
  kind: RuleActionKind;
  workspace: string;
  sessionStrategy: SessionStrategy;
  pinnedSessionId?: string;
  prompt: string;
  renderer: "secure-envelope-v1" | "legacy-placeholder-v1";
  model?: string | { providerID?: string; modelID?: string };
  agent?: string;
  permissionProfile: string;
  replyMode: "reply" | "replyAll";
}

export interface NormalizedRule extends Omit<RuleDefinition, "action"> {
  id: string;
  enabled: boolean;
  action: NormalizedRuleAction;
  include: Required<Pick<RuleIncludeDefinition, "subject" | "from" | "receivedAt" | "body">> & {
    attachments: "none" | "metadata-only" | "content";
  };
}

export interface WorkflowRun {
  id: string;
  idempotencyKey: string;
  mailId: string;
  ruleId?: string;
  ruleVersionId?: string;
  actionKind: RuleActionKind;
  status: RunStatus;
  source: string;
  input: JsonObject;
  result?: JsonObject;
  errorCode?: string;
  errorMessage?: string;
  attemptCount: number;
  nextAttemptAt?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface DraftRecord {
  id: string;
  runId: string;
  mailId: string;
  replyMode: "reply" | "replyAll";
  subject: string;
  body: string;
  bodyHash: string;
  version: number;
  status: string;
  outlookDraftId?: string;
  outlookLocator?: JsonObject;
  outlookContentHash?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalRecord {
  id: string;
  runId: string;
  draftId: string;
  action: string;
  status: "pending" | "approved" | "rejected" | "invalidated";
  contentHash: string;
  requestedAt: string;
  decidedAt?: string;
  decidedBy?: string;
  reason?: string;
}

export interface OpenCodeHealth {
  ok: boolean;
  version?: string;
  details?: unknown;
}

export interface OpenCodeSessionStatus {
  state: "idle" | "busy" | "waiting" | "failed" | "unknown";
  raw?: unknown;
  error?: string;
}

export interface OpenCodeMessage {
  id?: string;
  role?: string;
  text: string;
  raw?: unknown;
}

export interface OpenCodeAdapterLike {
  health(signal?: AbortSignal): Promise<OpenCodeHealth>;
  createSession(input: { directory: string; title: string; signal?: AbortSignal }): Promise<{ sessionId: string }>;
  promptAsync(input: {
    sessionId: string;
    text: string;
    directory?: string;
    model?: string | { providerID?: string; modelID?: string };
    agent?: string;
    permissionProfile?: string;
    signal?: AbortSignal;
  }): Promise<{ accepted: boolean; messageId?: string }>;
  getStatus(sessionId: string, signal?: AbortSignal): Promise<OpenCodeSessionStatus>;
  getMessages?(sessionId: string, signal?: AbortSignal): Promise<OpenCodeMessage[]>;
  abort?(sessionId: string, signal?: AbortSignal): Promise<void>;
}

export interface DomainEvent {
  type: string;
  at: string;
  data: JsonObject;
}
