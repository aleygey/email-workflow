import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeRule } from "../../src/core/repository.js";
import type { RuleDefinition } from "../../src/core/types.js";
import { buildLegacyMigration, createMigrationReport } from "../../src/legacy/importer.js";

const rulesText = JSON.stringify({
  settings: {
    mailflow: {
      rulesJson: JSON.stringify([
        {
          id: "rule-中文",
          name: "客户邮件",
          enabled: true,
          folder: "收件箱\\重要",
          fromContains: "example.com",
          subjectContains: "故障",
          subjectRegex: "故障|失败",
          unreadOnly: true,
          action: "ai-review-reply",
          prompt: "主题：{subject}\n发件人：{from}\n{body}",
          includeSubject: true,
          includeFrom: true,
          includeReceived: true,
          includeBody: true,
          includeAttachments: false,
          model: "provider/model",
          sessionId: "ses_pinned",
          maxPerScan: 3,
          futureLegacyField: { preserved: true },
        },
        {
          id: "bad-regex",
          name: "坏规则",
          enabled: true,
          action: "trigger-session",
          subjectRegex: "[",
        },
      ]),
    },
  },
});

const stateText = JSON.stringify({
  processed: {
    "rule-中文": ["entry-1", "entry-1", "entry-2"],
  },
  pending: [
    {
      id: "queue-pending",
      status: "pending",
      ruleId: "rule-中文",
      entryId: "entry-3",
      sessionId: "ses_1",
      draftBody: "待审批草稿",
      createdAt: "2026-08-17T00:00:00.000Z",
    },
    {
      id: "queue-sending",
      status: "sending",
      ruleId: "rule-中文",
      entryId: "entry-4",
      draft: { body: "可能已经发送" },
    },
  ],
  history: [{ id: "queue-done", status: "done", sentAt: "2026-08-17T01:00:00.000Z" }],
  lastScanAt: "2026-08-17T02:00:00.000Z",
});

test("legacy importer preserves complete rule data and pinned session semantics", () => {
  const bundle = buildLegacyMigration({
    rulesText,
    stateText,
    rulesPath: "/legacy/rules.json",
    statePath: "/legacy/mailflow-state.json",
    generatedAt: "2026-08-17T03:00:00.000Z",
  });
  assert.equal(bundle.rules.length, 2);
  const first = bundle.rules[0];
  assert.equal(first?.legacyId, "rule-中文");
  assert.equal(first?.enabled, true);
  assert.deepEqual(first?.raw.futureLegacyField, { preserved: true });
  assert.ok(first?.unmappedFields.includes("futureLegacyField"));
  const action = first?.definition.action as Record<string, unknown>;
  assert.equal(action.kind, "ai-review-reply");
  assert.equal(action.sessionStrategy, "pinned-session");
  assert.equal(action.pinnedSessionId, "ses_pinned");
  assert.equal(action.renderer, "legacy-placeholder-v1");
  assert.equal((first?.definition.policy as Record<string, unknown>).reply, "approval-required");
  assert.deepEqual(
    ((first?.definition.metadata as Record<string, unknown>).legacy as Record<string, unknown>).promptPlaceholders,
    ["subject", "from", "body"],
  );
  assert.equal(bundle.rules[1]?.enabled, false);
  assert.doesNotThrow(() => normalizeRule(bundle.rules[1]?.definition as unknown as RuleDefinition));
  assert.ok(bundle.issues.some((issue) => issue.code === "INVALID_SUBJECT_REGEX"));
  assert.equal(bundle.source.rules.rawJson, rulesText);
  assert.equal(bundle.source.state.rawJson, stateText);
});

test("processed IDs are deduplicated per rule and queue states map safely", () => {
  const bundle = buildLegacyMigration({ rulesText, stateText });
  assert.equal(bundle.receipts.length, 2);
  assert.deepEqual(
    bundle.queueItems.map((item) => [item.legacyQueueId, item.status]),
    [
      ["queue-pending", "awaiting_approval"],
      ["queue-sending", "send_unknown"],
      ["queue-done", "sent"],
    ],
  );
  const unknown = bundle.queueItems.find((item) => item.status === "send_unknown");
  assert.equal(unknown?.requiresReconciliation, true);
  assert.equal(unknown?.automaticRetryAllowed, false);
  assert.ok(bundle.issues.some((issue) => issue.code === "SEND_RECONCILIATION_REQUIRED"));
});

test("dry-run report is redacted and deterministic source files remain snapshots", () => {
  const bundle = buildLegacyMigration({ rulesText, stateText, generatedAt: "2026-08-17T03:00:00.000Z" });
  const report = createMigrationReport(bundle);
  assert.equal(report.mode, "dry-run");
  assert.equal(report.summary.rules, 2);
  assert.equal(report.summary.receipts, 2);
  assert.equal(report.summary.queueByStatus.send_unknown, 1);
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes("可能已经发送"), false);
  assert.equal("rawJson" in report.sources.rules, false);
});

test("invalid rules never silently disappear", () => {
  const bundle = buildLegacyMigration({
    rulesText: JSON.stringify(["not-an-object", { id: "unsupported", enabled: true, action: "run-shell" }]),
    stateText: "{}",
  });
  assert.equal(bundle.rules.length, 1);
  assert.equal(bundle.rules[0]?.enabled, false);
  assert.doesNotThrow(() => normalizeRule(bundle.rules[0]?.definition as unknown as RuleDefinition));
  assert.ok(bundle.issues.some((issue) => issue.code === "INVALID_RULE"));
  assert.ok(bundle.issues.some((issue) => issue.code === "UNSUPPORTED_ACTION"));
});
