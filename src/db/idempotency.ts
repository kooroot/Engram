import { createHash } from 'node:crypto';
import type { DbAdapter, DbStatement } from './driver.js';

export class IdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT';
  constructor(message: string) {
    super(message);
    this.name = 'IdempotencyConflictError';
  }
}

interface IdempotencyRow {
  namespace: string;
  key: string;
  tool: string;
  request_hash: string | null;
  response_json: string;
  created_at: number;
}

const DEFAULT_IDEMPOTENCY_TTL_MS = 7 * 86_400_000;

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = canonicalize(v);
  }
  return out;
}

export function hashIdempotencyPayload(payload: unknown): string | null {
  if (payload === undefined) return null;
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(payload)), 'utf8')
    .digest('hex');
}

/**
 * Persistent namespace-scoped idempotency key store (migrations 014 & 017)
 * preventing duplicate writes on Remote MCP / HTTP retries while ensuring:
 *   - Keys are isolated per namespace (zero cross-namespace existence/tool oracle)
 *   - Reusing a key with a different tool or payload throws `IdempotencyConflictError`
 *   - Expired entries are automatically pruned
 */
export class IdempotencyStore {
  private readonly getStmt: DbStatement;
  private readonly insertStmt: DbStatement;
  private readonly deleteExpiredKeyStmt: DbStatement;
  private readonly pruneStmt: DbStatement;
  private readonly db: DbAdapter;
  private writesSincePrune = 0;

  constructor(db: DbAdapter) {
    this.db = db;
    this.getStmt = db.prepare(
      'SELECT namespace, key, tool, request_hash, response_json, created_at FROM idempotency_keys WHERE namespace = ? AND key = ?'
    );
    this.insertStmt = db.prepare(`
      INSERT OR IGNORE INTO idempotency_keys (namespace, key, tool, request_hash, response_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    this.deleteExpiredKeyStmt = db.prepare(
      'DELETE FROM idempotency_keys WHERE namespace = ? AND key = ? AND created_at < ?'
    );
    this.pruneStmt = db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?');
  }

  /**
   * Look up a cached response for `(namespace, key)`. Returns `null` on miss or expiry.
   * Throws `IdempotencyConflictError` if the key was already used in THIS namespace
   * for a different tool or a different request payload.
   */
  get<T = unknown>(
    key: string,
    namespace: string,
    tool: string,
    requestPayload?: unknown,
    ttlMs: number = DEFAULT_IDEMPOTENCY_TTL_MS,
  ): T | null {
    const row = this.getStmt.get(namespace, key) as IdempotencyRow | undefined;
    if (!row) return null;
    if (Date.now() - row.created_at > ttlMs) {
      this.deleteExpiredKeyStmt.run(namespace, key, Date.now() - ttlMs);
      return null;
    }
    if (row.tool !== tool) {
      throw new IdempotencyConflictError(
        `Idempotency key '${key}' was already used for a different operation in this namespace`,
      );
    }
    const reqHash = hashIdempotencyPayload(requestPayload);
    if (reqHash && row.request_hash && row.request_hash !== reqHash) {
      throw new IdempotencyConflictError(
        `Idempotency key '${key}' was already used with a different request payload`,
      );
    }
    try {
      return JSON.parse(row.response_json) as T;
    } catch {
      return null;
    }
  }

  set(
    key: string,
    namespace: string,
    tool: string,
    response: unknown,
    requestPayload?: unknown,
  ): void {
    const reqHash = hashIdempotencyPayload(requestPayload);
    this.insertStmt.run(namespace, key, tool, reqHash, JSON.stringify(response), Date.now());
    this.writesSincePrune += 1;
    if (this.writesSincePrune >= 100) {
      this.writesSincePrune = 0;
      try { this.prune(); } catch { /* best-effort */ }
    }
  }

  /**
   * Execute `fn` at most once per `(namespace, key, tool, requestPayload)`.
   * Synchronous `fn` executes inside `BEGIN IMMEDIATE` for full atomicity;
   * async `fn` checks under `BEGIN IMMEDIATE` before and after awaiting.
   */
  async run<T>(
    key: string | undefined,
    namespace: string,
    tool: string,
    fn: () => T | Promise<T>,
    requestPayload?: unknown,
  ): Promise<{ value: T; replayed: boolean }> {
    if (!key) {
      return { value: await fn(), replayed: false };
    }

    const reqHash = hashIdempotencyPayload(requestPayload);

    // Check existing entry atomically first
    const check = this.db.transaction(() =>
      this.get<T>(key, namespace, tool, requestPayload),
    ).immediate;
    const cached = check();
    if (cached !== null) {
      return { value: cached, replayed: true };
    }

    const value = await fn();

    // Persist atomically; if a concurrent caller raced and committed first,
    // verify conflict/replay cleanly and return the canonical cached response.
    const commit = this.db.transaction((): { value: T; replayed: boolean } => {
      const raced = this.get<T>(key, namespace, tool, requestPayload);
      if (raced !== null) {
        return { value: raced, replayed: true };
      }
      this.insertStmt.run(namespace, key, tool, reqHash, JSON.stringify(value), Date.now());
      this.writesSincePrune += 1;
      if (this.writesSincePrune >= 100) {
        this.writesSincePrune = 0;
        this.prune();
      }
      return { value, replayed: false };
    }).immediate;

    return commit();
  }

  /** Prune entries older than `maxAgeMs` (default 7 days). */
  prune(maxAgeMs: number = DEFAULT_IDEMPOTENCY_TTL_MS): number {
    const cutoff = Date.now() - maxAgeMs;
    return this.pruneStmt.run(cutoff).changes;
  }
}
