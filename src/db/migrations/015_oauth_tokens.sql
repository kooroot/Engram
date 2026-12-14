-- v2.0.1: Persistent OAuth 2.1 access and rotating refresh tokens.
-- Stores only SHA-256 hex digests (never plaintext tokens).

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_digest TEXT PRIMARY KEY,
  token_kind   TEXT NOT NULL CHECK(token_kind IN ('access', 'refresh')),
  client_id    TEXT NOT NULL,
  caller_json  TEXT NOT NULL,
  expires_at   INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expires ON oauth_tokens(expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client  ON oauth_tokens(client_id, token_kind);
