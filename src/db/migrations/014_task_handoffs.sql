-- v2 Phase 1: Idempotency keys (safe Remote MCP retries) and cross-agent task handoffs.

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key           TEXT PRIMARY KEY,
  namespace     TEXT NOT NULL,
  tool          TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_idem_created ON idempotency_keys(created_at);

CREATE TABLE IF NOT EXISTS task_handoffs (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL,
  namespace        TEXT NOT NULL,
  from_agent       TEXT NOT NULL,
  from_role        TEXT,
  to_role          TEXT,
  status           TEXT NOT NULL CHECK(status IN ('in_progress','handoff','review','completed','failed')),
  summary          TEXT NOT NULL,
  artifacts_json   TEXT NOT NULL DEFAULT '[]',
  open_issues_json TEXT NOT NULL DEFAULT '[]',
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
);

CREATE INDEX IF NOT EXISTS idx_handoffs_task ON task_handoffs(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_handoffs_ns   ON task_handoffs(namespace, created_at DESC);
