-- v2.1.0 (P1): OAuth 2.1 refresh token family reuse detection, absolute
-- session lifetime bounds, and SQLite-persisted RFC 7591 dynamic clients.

ALTER TABLE oauth_tokens ADD COLUMN family_id           TEXT;
ALTER TABLE oauth_tokens ADD COLUMN consumed_at         INTEGER;
ALTER TABLE oauth_tokens ADD COLUMN absolute_expires_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(family_id);

CREATE TABLE IF NOT EXISTS oauth_dynamic_clients (
  client_id   TEXT PRIMARY KEY,
  config_json TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_dcr_expires ON oauth_dynamic_clients(expires_at);
