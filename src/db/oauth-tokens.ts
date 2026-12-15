/**
 * Persistent SQLite store for OAuth 2.1 access & rotating refresh tokens
 * (migrations 015 & 016), plus RFC 7591 dynamic client registrations.
 *
 * Security invariants:
 *   - Stores SHA-256 hex digests only (never plaintext tokens).
 *   - Refresh token consumption marks `consumed_at` instead of deleting so a
 *     replayed/stolen refresh token is detected and revokes the ENTIRE token family.
 *   - Enforces absolute session expiry (`absolute_expires_at`) across rotations.
 *   - Persists dynamically registered clients (`oauth_dynamic_clients`) with TTL
 *     so restarts never orphan active DCR access/refresh tokens.
 */
import type { DbAdapter, DbStatement } from './driver.js';
import type { CallerContext } from '../policy/index.js';
import type { OAuthClientConfig } from '../auth/tokens.js';

export type OAuthTokenKind = 'access' | 'refresh';

export interface StoredOAuthToken {
  readonly tokenDigestHex: string;
  readonly kind: OAuthTokenKind;
  readonly clientId: string;
  readonly caller: CallerContext;
  readonly expiresAt: number;
  readonly familyId?: string | null;
  readonly absoluteExpiresAt?: number | null;
  readonly consumedAt?: number | null;
}

export type ConsumeRefreshResult =
  | { status: 'ok'; token: StoredOAuthToken }
  | { status: 'reused'; familyId: string | null; clientId: string }
  | { status: 'invalid' | 'expired' };

interface OAuthTokenRow {
  token_digest: string;
  token_kind: OAuthTokenKind;
  client_id: string;
  caller_json: string;
  expires_at: number;
  created_at: number;
  family_id?: string | null;
  consumed_at?: number | null;
  absolute_expires_at?: number | null;
}

interface DynamicClientRow {
  client_id: string;
  config_json: string;
  created_at: number;
  expires_at: number;
}

export class OAuthTokenStore {
  private readonly insertStmt: DbStatement;
  private readonly getStmt: DbStatement;
  private readonly getAnyStmt: DbStatement;
  private readonly markConsumedStmt: DbStatement;
  private readonly deleteStmt: DbStatement;
  private readonly deleteFamilyStmt: DbStatement;
  private readonly deleteClientStmt: DbStatement;
  private readonly pruneStmt: DbStatement;
  private readonly insertClientStmt: DbStatement;
  private readonly getClientStmt: DbStatement;
  private readonly listClientsStmt: DbStatement;
  private readonly deleteClientMetaStmt: DbStatement;
  private readonly pruneClientsStmt: DbStatement;
  private readonly oldestUnapprovedClientStmt: DbStatement;
  private readonly consumeRefreshTxn: (digestHex: string, now: number) => ConsumeRefreshResult;

  constructor(private readonly db: DbAdapter) {
    this.insertStmt = db.prepare(`
      INSERT OR REPLACE INTO oauth_tokens
        (token_digest, token_kind, client_id, caller_json, expires_at, created_at, family_id, consumed_at, absolute_expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.getStmt = db.prepare(
      'SELECT * FROM oauth_tokens WHERE token_digest = ? AND token_kind = ?'
    );
    this.getAnyStmt = db.prepare(
      'SELECT * FROM oauth_tokens WHERE token_digest = ?'
    );
    this.markConsumedStmt = db.prepare(
      'UPDATE oauth_tokens SET consumed_at = ? WHERE token_digest = ?'
    );
    this.deleteStmt = db.prepare('DELETE FROM oauth_tokens WHERE token_digest = ?');
    this.deleteFamilyStmt = db.prepare('DELETE FROM oauth_tokens WHERE family_id = ?');
    this.deleteClientStmt = db.prepare('DELETE FROM oauth_tokens WHERE client_id = ?');
    this.pruneStmt = db.prepare(
      'DELETE FROM oauth_tokens WHERE expires_at <= ? OR (absolute_expires_at IS NOT NULL AND absolute_expires_at <= ?)'
    );

    this.insertClientStmt = db.prepare(`
      INSERT OR REPLACE INTO oauth_dynamic_clients (client_id, config_json, created_at, expires_at)
      VALUES (?, ?, ?, ?)
    `);
    this.getClientStmt = db.prepare(
      'SELECT * FROM oauth_dynamic_clients WHERE client_id = ?'
    );
    this.listClientsStmt = db.prepare(
      'SELECT * FROM oauth_dynamic_clients WHERE expires_at > ?'
    );
    this.deleteClientMetaStmt = db.prepare(
      'DELETE FROM oauth_dynamic_clients WHERE client_id = ?'
    );
    this.pruneClientsStmt = db.prepare(
      'DELETE FROM oauth_dynamic_clients WHERE expires_at <= ?'
    );
    this.oldestUnapprovedClientStmt = db.prepare(`
      SELECT c.client_id
      FROM oauth_dynamic_clients c
      WHERE NOT EXISTS (
        SELECT 1 FROM oauth_tokens t WHERE t.client_id = c.client_id
      )
      ORDER BY c.created_at ASC
      LIMIT 1
    `);

    // Atomic single-use consumption with family reuse detection (authz-06)
    this.consumeRefreshTxn = db.transaction((digestHex: string, now: number): ConsumeRefreshResult => {
      const row = this.getStmt.get(digestHex, 'refresh') as OAuthTokenRow | undefined;
      if (!row) return { status: 'invalid' };

      // Reuse of an already-rotated refresh token -> revoke ENTIRE token family immediately!
      if (row.consumed_at != null) {
        if (row.family_id) {
          this.deleteFamilyStmt.run(row.family_id);
        } else {
          this.deleteClientStmt.run(row.client_id);
        }
        return { status: 'reused', familyId: row.family_id ?? null, clientId: row.client_id };
      }

      const absExpired = row.absolute_expires_at != null && row.absolute_expires_at <= now;
      if (row.expires_at <= now || absExpired) {
        this.deleteStmt.run(digestHex);
        return { status: 'expired' };
      }

      // Mark consumed (tombstone retained until expires_at to detect replay)
      this.markConsumedStmt.run(now, digestHex);
      const token = this.hydrate(row);
      return token ? { status: 'ok', token } : { status: 'invalid' };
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
        familyId: row.family_id ?? null,
        absoluteExpiresAt: row.absolute_expires_at ?? null,
        consumedAt: row.consumed_at ?? null,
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
      record.familyId ?? null,
      record.consumedAt ?? null,
      record.absoluteExpiresAt ?? null,
    );
  }

  get(tokenDigestHex: string, kind: OAuthTokenKind): StoredOAuthToken | null {
    const row = this.getStmt.get(tokenDigestHex, kind) as OAuthTokenRow | undefined;
    if (!row) return null;
    const now = Date.now();
    if (
      row.expires_at <= now
      || (row.absolute_expires_at != null && row.absolute_expires_at <= now)
    ) {
      this.deleteStmt.run(tokenDigestHex);
      return null;
    }
    return this.hydrate(row);
  }

  getAny(tokenDigestHex: string): StoredOAuthToken | null {
    const row = this.getAnyStmt.get(tokenDigestHex) as OAuthTokenRow | undefined;
    if (!row) return null;
    return this.hydrate(row);
  }

  /** Atomically consume a rotating refresh token with family reuse detection. */
  consumeRefresh(tokenDigestHex: string): ConsumeRefreshResult {
    return this.consumeRefreshTxn(tokenDigestHex, Date.now());
  }

  revoke(tokenDigestHex: string): number {
    return this.deleteStmt.run(tokenDigestHex).changes;
  }

  revokeFamily(familyId: string): number {
    return this.deleteFamilyStmt.run(familyId).changes;
  }

  revokeClient(clientId: string): number {
    return this.deleteClientStmt.run(clientId).changes;
  }

  pruneExpired(now: number = Date.now()): number {
    return this.pruneStmt.run(now, now).changes;
  }

  // ─── Dynamic Client Persistence (authz-07) ─────────────────

  saveDynamicClient(client: OAuthClientConfig, expiresAt: number): void {
    this.insertClientStmt.run(
      client.client_id,
      JSON.stringify(client),
      Date.now(),
      expiresAt,
    );
  }

  getDynamicClient(clientId: string): OAuthClientConfig | null {
    const row = this.getClientStmt.get(clientId) as DynamicClientRow | undefined;
    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      this.deleteClientMetaStmt.run(clientId);
      this.deleteClientStmt.run(clientId);
      return null;
    }
    try {
      return JSON.parse(row.config_json) as OAuthClientConfig;
    } catch {
      return null;
    }
  }

  listDynamicClients(now: number = Date.now()): OAuthClientConfig[] {
    const rows = this.listClientsStmt.all(now) as DynamicClientRow[];
    const out: OAuthClientConfig[] = [];
    for (const r of rows) {
      try { out.push(JSON.parse(r.config_json) as OAuthClientConfig); } catch { /* skip corrupt */ }
    }
    return out;
  }

  deleteDynamicClient(clientId: string): void {
    this.deleteClientMetaStmt.run(clientId);
    this.deleteClientStmt.run(clientId);
  }

  pruneExpiredDynamicClients(now: number = Date.now()): number {
    return this.pruneClientsStmt.run(now).changes;
  }

  deleteOldestUnapprovedDynamicClient(): string | null {
    const row = this.oldestUnapprovedClientStmt.get() as { client_id: string } | undefined;
    if (!row) return null;
    this.deleteDynamicClient(row.client_id);
    return row.client_id;
  }
}
