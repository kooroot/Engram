-- v2 Phase 1: Agent, role, and task attribution across all mutable tables and logs.
-- All columns are nullable for 100% zero-downtime compatibility with existing v0.x DBs.

ALTER TABLE nodes        ADD COLUMN source_agent TEXT;
ALTER TABLE nodes        ADD COLUMN task_id      TEXT;
ALTER TABLE edges        ADD COLUMN source_agent TEXT;
ALTER TABLE edges        ADD COLUMN task_id      TEXT;
ALTER TABLE events       ADD COLUMN agent_id     TEXT;
ALTER TABLE events       ADD COLUMN role         TEXT;
ALTER TABLE events       ADD COLUMN task_id      TEXT;
ALTER TABLE node_history ADD COLUMN source_agent TEXT;
ALTER TABLE usage_log    ADD COLUMN agent_id     TEXT;

CREATE INDEX IF NOT EXISTS idx_nodes_task     ON nodes(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_task    ON events(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_agent   ON events(agent_id, timestamp) WHERE agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_usage_agent_ts ON usage_log(agent_id, ts) WHERE agent_id IS NOT NULL;
