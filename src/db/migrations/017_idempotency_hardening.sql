-- v2.1.1 (P2): Scope idempotency keys per namespace (prevents cross-namespace
-- existence/tool oracle leaks) and record SHA-256 request_hash so reusing a key
-- with a different payload returns 409 IDEMPOTENCY_CONFLICT.

CREATE TABLE IF NOT EXISTS idempotency_keys_v2 (
  namespace     TEXT NOT NULL,
  key           TEXT NOT NULL,
  tool          TEXT NOT NULL,
  request_hash  TEXT,
  response_json TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (namespace, key)
);

INSERT OR IGNORE INTO idempotency_keys_v2
  (namespace, key, tool, request_hash, response_json, created_at)
SELECT namespace, key, tool, NULL, response_json, created_at
FROM idempotency_keys;

DROP TABLE idempotency_keys;
ALTER TABLE idempotency_keys_v2 RENAME TO idempotency_keys;

CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_keys(created_at);
