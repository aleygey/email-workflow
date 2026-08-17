PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  current_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rule_versions (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES rules(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  definition_json TEXT NOT NULL,
  definition_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(rule_id, version)
);

CREATE TABLE IF NOT EXISTS mail_items (
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL,
  provider_message_id TEXT NOT NULL,
  conversation_id TEXT,
  store_id TEXT,
  entry_id TEXT,
  folder TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  from_address TEXT NOT NULL DEFAULT '',
  received_at TEXT NOT NULL,
  unread INTEGER NOT NULL DEFAULT 1 CHECK (unread IN (0, 1)),
  body_text TEXT NOT NULL DEFAULT '',
  body_hash TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  raw_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(mailbox_id, provider_message_id)
);

CREATE INDEX IF NOT EXISTS idx_mail_items_received ON mail_items(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_mail_items_conversation ON mail_items(mailbox_id, conversation_id);

CREATE TABLE IF NOT EXISTS mail_events (
  id TEXT PRIMARY KEY,
  connector_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  mail_id TEXT NOT NULL REFERENCES mail_items(id),
  provider_message_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  duplicate INTEGER NOT NULL DEFAULT 0 CHECK (duplicate IN (0, 1)),
  processed_at TEXT,
  UNIQUE(connector_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_mail_events_mail ON mail_events(mail_id, received_at DESC);

CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  mail_id TEXT NOT NULL REFERENCES mail_items(id),
  rule_id TEXT REFERENCES rules(id),
  rule_version_id TEXT REFERENCES rule_versions(id),
  action_kind TEXT NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'automatic',
  input_json TEXT NOT NULL,
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_ready ON workflow_runs(status, next_attempt_at, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_mail ON workflow_runs(mail_id, created_at DESC);

CREATE TABLE IF NOT EXISTS run_attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  error_code TEXT,
  error_message TEXT,
  response_json TEXT,
  UNIQUE(run_id, attempt)
);

CREATE TABLE IF NOT EXISTS opencode_sessions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES workflow_runs(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  message_id TEXT,
  strategy TEXT NOT NULL,
  stable_marker TEXT NOT NULL,
  status TEXT NOT NULL,
  prompt_hash TEXT,
  prompt_sent_at TEXT,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_opencode_session_id ON opencode_sessions(session_id);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  mail_id TEXT NOT NULL REFERENCES mail_items(id),
  reply_mode TEXT NOT NULL DEFAULT 'reply',
  subject TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  outlook_draft_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, version)
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, requested_at DESC);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  details_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_aggregate ON audit_log(aggregate_type, aggregate_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS connector_checkpoints (
  connector_id TEXT PRIMARY KEY,
  checkpoint TEXT,
  status TEXT NOT NULL DEFAULT 'unknown',
  details_json TEXT NOT NULL DEFAULT '{}',
  last_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connector_commands (
  id TEXT PRIMARY KEY,
  connector_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at TEXT,
  result_json TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_connector_commands_ready ON connector_commands(status, created_at);

CREATE TABLE IF NOT EXISTS legacy_mappings (
  id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL,
  legacy_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  source_hash TEXT,
  raw_json TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  UNIQUE(source_kind, legacy_id, target_kind)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
