CREATE INDEX IF NOT EXISTS idx_workflow_runs_lease_recovery
  ON workflow_runs(status, lease_expires_at, updated_at);
