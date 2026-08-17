# Connector HTTP contract (v1)

Every request uses `Authorization: Bearer <connectorToken>` and `X-Mailflow-Connector-Id`. `connectorId` is URL-escaped in every path. The connector accepts extra JSON response properties and both a bare command array and `{ "commands": [...] }` from lease.

## Upload events

`POST /v1/connector/{connectorId}/events`

```json
{
  "connectorId": "outlook-workstation-01",
  "events": [{
    "eventId": "evt_<sha256>",
    "connectorId": "outlook-workstation-01",
    "type": "mail.received",
    "occurredAt": "2026-08-17T01:02:03Z",
    "source": "outlook-classic",
    "mail": {
      "locator": { "entryId": "...", "storeId": "...", "folderPath": "\\Mailbox\\Inbox" },
      "internetMessageId": "<id@example.com>",
      "conversationId": "...",
      "subject": "...",
      "senderName": "...",
      "senderAddress": "sender@example.com",
      "to": [], "cc": [],
      "receivedAt": "2026-08-17T01:02:00Z",
      "unread": true,
      "folderPath": "\\Mailbox\\Inbox",
      "body": "...", "htmlBody": null,
      "attachments": []
    },
    "checkpoint": { "scope": "<store>|<folder>", "receivedAt": "2026-08-17T01:02:00Z" }
  }]
}
```

Automatic events include bounded plain text and omit HTML. `mail.get` accepts `includeBody` and an explicit `includeHtml`; HTML remains omitted unless requested. This keeps event batches below the core request limit and avoids treating active email markup as transport metadata.

Return `2xx` with `{ "acceptedEventIds": ["evt_..."] }`. A `204` or a response without IDs acknowledges the whole submitted batch. Non-2xx leaves every event in the local JSONL outbox.

## Heartbeat

`POST /v1/connector/{connectorId}/heartbeat` receives connector status, version, machine/user, pending event count, start time, send time, and Outlook version. Status is `connected` while the classic Outlook COM session is active, `disconnected` while the tray process waits to reconnect, and `offline` on best-effort graceful process shutdown. Core must treat an old heartbeat as stale rather than considering a historical checkpoint permanently connected.

## Lease commands

`POST /v1/connector/{connectorId}/commands/lease`

```json
{ "connectorId": "...", "maxCommands": 5, "leaseSeconds": 45 }
```

Response:

```json
{
  "commands": [{
    "commandId": "cmd_123",
    "type": "mail.get",
    "arguments": { "locator": { "entryId": "...", "storeId": "..." }, "includeBody": true },
    "leaseExpiresAt": "2026-08-17T01:03:00Z"
  }]
}
```

Supported types are `mail.search`, `mail.get`, `attachments.list`, `attachment.export`, `draft.create-reply`, `draft.update`, `draft.send`, and `reconcile`. Legacy aliases listed in the source switch are accepted during migration. Attachment output paths are generated under the configured export root; commands cannot supply a path. `draft.send` requires `draftId`, locator, and (by default) a non-empty one-time `approvalToken`.

`draft.create-reply` is idempotent by `MailflowDraftId` only when both the freshly recomputed Outlook content fingerprint and the normalized original create payload still match their stored values. Reusing a draft ID for another subject/body/source fails with `draft_create_conflict`; editing the Outlook draft before a lost create completion is retried fails with `draft_changed` instead of silently approving the edited content.

### Versioned draft update

`draft.update` safely synchronizes an already-created Outlook draft after a Core-side edit. Arguments are:

```json
{
  "draftId": "draft_123",
  "version": 2,
  "locator": { "entryId": "...", "storeId": "..." },
  "expectedContentHash": "the contentHash returned for version 1",
  "runId": "run_123",
  "subject": "optional replacement",
  "body": "optional full plain-text replacement",
  "to": ["optional@example.com"],
  "cc": [],
  "bcc": []
}
```

Use either `body` or `htmlBody`, never both. Omitted recipient properties are unchanged; an explicit empty array clears that recipient class. The command locates the draft by locator and verifies its `MailflowDraftId`, or searches Drafts by `MailflowDraftId` when locator is absent. `version` must be exactly the current Outlook version plus one, and `expectedContentHash` must match both the stored and freshly recomputed fingerprint. Replaying the same version is idempotent only while Outlook content still matches its stored fingerprint **and** the normalized update payload matches the one that originally produced that version; a different same-version payload fails with `draft_version_conflict`. The result includes `draftId`, `version`, `fingerprintSchema`, `contentHash`, `locator`, `subject`, `to`, `cc`, `bcc`, and `state`.

The `mailflow-draft-content-v2` fingerprint covers normalized subject, resolved To/Cc/Bcc addresses, body format and body, plus attachment index/name/size/content-id/MIME metadata. Consequently, edits to recipients, subject, body, or attachment metadata invalidate a previously approved send. Core must complete `draft.update`, persist its returned locator/hash/version, and only then create or decide the matching approval. `draft.send` always requires that returned value as `expectedContentHash`; the approval token cannot bypass this content binding.

## Complete command

`POST /v1/connector/{connectorId}/commands/{commandId}/complete`

```json
{
  "connectorId": "...",
  "commandId": "cmd_123",
  "status": "succeeded",
  "result": {},
  "error": null,
  "completedAt": "2026-08-17T01:02:30Z"
}
```

Failures use `{ "status": "failed", "result": null, "error": { "code": "...", "message": "...", "retryable": false } }`. Core should make lease and completion idempotent by `commandId`. A `send_unknown` failure is never automatically converted into another `draft.send`; core must issue `reconcile` and require a new approval decision if the result remains unknown.

`reconcile` normally only reports `draft`, `sent`, `send_unknown`, or `not_found`. After a human/provider check, core may send `resolution: "not-sent"` while the marked item is still in Drafts, or `resolution: "sent"` after external confirmation. This durably resolves the local send journal; a subsequent send still requires a fresh approval command.
