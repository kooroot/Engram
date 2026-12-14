/**
 * Persistent SQLite store for OAuth 2.1 access & rotating refresh tokens
 * (migration 015). Stores SHA-256 hex digests only — never plaintext tokens.
 */
import type { DbAdapter, DbStatement } from './driver.js';
import type { CallerContext } from '../policy/index.js';

export type OAuthTokenKind = 'access' | 'refresh';

export interface StoredOAuthToken {
  readonly tokenDigestHex: string;
  readonly kind: OAuthTokenKind;
  readonly clientId: string;
  readonly caller: CallerContext;
  readonly expiresAt: number;
}

interface OAuthTokenRow {
  token_digest: string;
  token_kind: OAuthTokenKind;
  client_id: string;
  caller_json: string;
  expires_at: number;
  created_at: number;
}

export class OAuthTokenStore {
  private readonly insertStmt: DbStatement;
  private readonly getStmt: DbStatement;
  private readonly deleteStmt: DbStatement;
  private readonly deleteClientStmt: DbStatement;
  private readonly pruneStmt: DbStatement;
  private readonly consumeTxn: (digestHex: string, kind: OAuthTokenKind, now: number) => StoredOAuthToken | null;

  constructor(private readonly db: DbAdapter) {
    this.insertStmt = db.prepare(`
      INSERT OR REPLACE INTO oauth_tokens
        (token_digest, token_kind, client_id, caller_json, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    this.getStmt = db.prepare(
      'SELECT * FROM oauth_tokens WHERE token_digest = ? AND token_kind = ?'
    );
    this.deleteStmt = db.prepare('DELETE FROM oauth_tokens WHERE token_digest = ?');
    this.deleteClientStmt = db.prepare('DELETE FROM oauth_tokens WHERE client_id = ?');
    this.pruneStmt = db.prepare('DELETE FROM oauth_tokens WHERE expires_at <= ?');

    // Atomic single-use consumption for rotating refresh tokens
    this.consumeTxn = db.transaction((digestHex: string, kind: OAuthTokenKind, now: number): StoredOAuthToken | null => {
      const row = this.getStmt.get(digestHex, kind) as OAuthTokenRow | undefined;
      if (!row) return null;
      this.deleteStmt.run(digestHex);
      if (row.expires_at <= now) return null;
      return this.hydrate(row);
    }).immediate;
  }

  private hydrate(row: OAuthTokenRow): StoredOAuthToken | null {
    try {
      const caller = JSON.parse(row.caller_json) as CallerContext;
      return {
        tokenDigestHex: row.token_digest,
        kind: row.token_kind,
        clientId: row.client_id,
        caller,
        expiresAt: row.expires_at,
      };
    } catch {
      return null;
    }
  }

  save(record: StoredOAuthToken): void {
    this.insertStmt.run(
      record.tokenDigestHex,
      record.kind,
      record.clientId,
      JSON.stringify(record.caller),
      record.expiresAt,
      Date.now(),
    );
  }

  get(tokenDigestHex: string, kind: OAuthTokenKind): StoredOAuthToken | null {
    const row = this.getStmt.get(tokenDigestHex, kind) as OAuthTokenRow | undefined;
    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      this.deleteStmt.run(tokenDigestHex);
      return null;
    }
    return this.hydrate(row);
  }

  /** Atomically look up and delete a single-use token (e.g. rotating refresh token). */
  consume(tokenDigestHex: string, kind: OAuthTokenKind): StoredOAuthToken | null {
    return this.consumeTxn(tokenDigestHex, kind, Date.now());
  }

  revoke(tokenDigestHex: string): number {
    return this.deleteStmt.run(tokenDigestHex).changes;
  }

  revokeClient(clientId: string): number {
    return this.deleteClientStmt.run(clientId).changes;
  }

  pruneExpired(now: number = Date.now()): number {
    return this.pruneStmt.run(now).changes;
  }
}
