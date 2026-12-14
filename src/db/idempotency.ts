import type { DbAdapter, DbStatement } from './driver.js';

export class IdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT';
  constructor(key: string, expectedTool: string, actualTool: string) {
    super(`Idempotency key '${key}' already used for '${actualTool}' (requested '${expectedTool}')`);
    this.name = 'IdempotencyConflictError';
  }
}

interface IdempotencyRow {
  key: string;
  namespace: string;
  tool: string;
  response_json: string;
  created_at: number;
}

/**
 * Persistent idempotency key store (migration 014) preventing duplicate writes
 * when Remote MCP or HTTP clients retry requests across flaky networks.
 */
export class IdempotencyStore {
  private readonly getStmt: DbStatement;
  private readonly insertStmt: DbStatement;
  private readonly pruneStmt: DbStatement;

  constructor(db: DbAdapter) {
    this.getStmt = db.prepare(
      'SELECT key, namespace, tool, response_json, created_at FROM idempotency_keys WHERE key = ?'
    );
    this.insertStmt = db.prepare(`
      INSERT OR IGNORE INTO idempotency_keys (key, namespace, tool, response_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    this.pruneStmt = db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?');
  }

  /**
   * Look up a cached response for `key`. Returns `null` on miss.
   * Throws `IdempotencyConflictError` if the key belongs to a different
   * namespace or tool (prevents cross-scope replay bugs).
   */
  get<T = unknown>(key: string, namespace: string, tool: string): T | null {
    const row = this.getStmt.get(key) as IdempotencyRow | undefined;
    if (!row) return null;
    if (row.namespace !== namespace || row.tool !== tool) {
      throw new IdempotencyConflictError(key, `${namespace}:${tool}`, `${row.namespace}:${row.tool}`);
    }
    try {
      return JSON.parse(row.response_json) as T;
    } catch {
      return null;
    }
  }

  set(key: string, namespace: string, tool: string, response: unknown): void {
    this.insertStmt.run(key, namespace, tool, JSON.stringify(response), Date.now());
  }

  /**
   * Execute `fn` at most once per `(key, namespace, tool)`. If `key` is omitted,
   * runs `fn` directly without persistence overhead.
   */
  async run<T>(
    key: string | undefined,
    namespace: string,
    tool: string,
    fn: () => T | Promise<T>,
  ): Promise<{ value: T; replayed: boolean }> {
    if (!key) {
      return { value: await fn(), replayed: false };
    }
    const cached = this.get<T>(key, namespace, tool);
    if (cached !== null) {
      return { value: cached, replayed: true };
    }
    const value = await fn();
    this.set(key, namespace, tool, value);
    return { value, replayed: false };
  }

  /** Prune entries older than `maxAgeMs` (default 7 days). */
  prune(maxAgeMs: number = 7 * 86_400_000): number {
    const cutoff = Date.now() - maxAgeMs;
    return this.pruneStmt.run(cutoff).changes;
  }
}
