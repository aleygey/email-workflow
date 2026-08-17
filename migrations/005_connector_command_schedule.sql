ALTER TABLE connector_commands ADD COLUMN available_at TEXT;

UPDATE connector_commands
SET available_at = created_at
WHERE available_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_connector_commands_available
  ON connector_commands(status, available_at, created_at);
