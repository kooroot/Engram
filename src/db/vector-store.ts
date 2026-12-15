import type { DbAdapter, DbStatement } from './driver.js';
import { ulid } from 'ulid';

type Stmt = DbStatement;

export interface VectorSearchResult {
  id: string;
  source_type: string;
  source_id: string;
  text: string;
  distance: number;
  namespace?: string;
}

export class VectorStore {
  private vecEnabled: boolean = false;
  private dimension: number;
  private namespace: string;

  private insertEmbeddingStmt: Stmt;
  private insertVecStmt: Stmt | null = null;
  private deleteEmbeddingStmt: Stmt;
  private deleteVecStmt: Stmt | null = null;
  private getBySourceStmt: Stmt;
  private getMetaByIdStmt: Stmt;

  private searchAllStmt: Stmt | null = null;
  private searchByTypeStmt: Stmt | null = null;
  private hasVecStmt: Stmt | null = null;

  constructor(
    private db: DbAdapter,
    dimension: number = 1536,
    namespace: string = 'default',
  ) {
    this.dimension = dimension;
    this.namespace = namespace;

    this.insertEmbeddingStmt = db.prepare(`
      INSERT OR REPLACE INTO embeddings (id, source_type, source_id, text, created_at, namespace)
      VALUES (@id, @source_type, @source_id, @text, strftime('%Y-%m-%dT%H:%M:%f','now'), @namespace)
    `);
    this.deleteEmbeddingStmt = db.prepare('DELETE FROM embeddings WHERE id = ? AND namespace = ?');
    this.getBySourceStmt = db.prepare(
      'SELECT * FROM embeddings WHERE source_type = ? AND source_id = ? AND namespace = ?'
    );
    this.getMetaByIdStmt = db.prepare('SELECT * FROM embeddings WHERE id = ? AND namespace = ?');
  }

  enableVec(loadFn: (db: DbAdapter) => void): boolean {
    try {
      loadFn(this.db);
      return this.prepareVecStatements();
    } catch {
      this.vecEnabled = false;
      return false;
    }
  }

  /**
   * Attach to a DB connection where `sqlite-vec` was already loaded (used by
   * lightweight `core.forNamespace(ns)` views sharing the same `vecDb`).
   */
  attachExistingVec(): boolean {
    try {
      return this.prepareVecStatements();
    } catch {
      this.vecEnabled = false;
      return false;
    }
  }

  private prepareVecStatements(): boolean {
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS vec_embeddings USING vec0(
        id TEXT PRIMARY KEY,
        embedding float[${this.dimension}]
      )
    `);
    this.insertVecStmt = this.db.prepare(
      'INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)'
    );
    this.deleteVecStmt = this.db.prepare(
      'DELETE FROM vec_embeddings WHERE id = ?'
    );
    this.hasVecStmt = this.db.prepare(
      'SELECT 1 FROM vec_embeddings WHERE id = ? LIMIT 1'
    );
    // Exact namespace-scoped cosine-distance queries over the
    // namespace-indexed `embeddings` table first (storage-06: prevents vec0's
    // global `k` cap from starving smaller namespaces).
    this.searchAllStmt = this.db.prepare(`
      SELECT e.id, vec_distance_cosine(v.embedding, ?) AS distance
      FROM embeddings e
      INNER JOIN vec_embeddings v ON v.id = e.id
      WHERE e.namespace = ?
      ORDER BY distance ASC
      LIMIT ?
    `);
    this.searchByTypeStmt = this.db.prepare(`
      SELECT e.id, vec_distance_cosine(v.embedding, ?) AS distance
      FROM embeddings e
      INNER JOIN vec_embeddings v ON v.id = e.id
      WHERE e.namespace = ?
        AND e.source_type = ?
      ORDER BY distance ASC
      LIMIT ?
    `);
    this.vecEnabled = true;
    return true;
  }

  get isVecEnabled(): boolean {
    return this.vecEnabled;
  }

  disableVec(): void {
    this.vecEnabled = false;
    this.insertVecStmt = null;
    this.deleteVecStmt = null;
    this.hasVecStmt = null;
    this.searchAllStmt = null;
    this.searchByTypeStmt = null;
  }

  get ns(): string {
    return this.namespace;
  }

  store(params: {
    source_type: 'node' | 'event' | 'edge_context';
    source_id: string;
    text: string;
    embedding: Float32Array | number[];
  }): string {
    const id = ulid();
    const vec = params.embedding instanceof Float32Array
      ? params.embedding
      : new Float32Array(params.embedding);

    if (vec.length !== this.dimension) {
      throw new Error(
        `Embedding dimension mismatch: expected ${this.dimension}, got ${vec.length}`
      );
    }

    const writeTxn = this.db.transaction(() => {
      this.insertEmbeddingStmt.run({
        id,
        source_type: params.source_type,
        source_id: params.source_id,
        text: params.text,
        namespace: this.namespace,
      });

      if (this.vecEnabled && this.insertVecStmt) {
        const buffer = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
        this.insertVecStmt.run(id, buffer);
      }
    });
    writeTxn.immediate();

    return id;
  }

  /**
   * Validate a replacement before changing the live index, then remove the
   * previous rows and insert the new metadata/vector in one transaction.
   */
  replaceBySource(params: {
    source_type: 'node' | 'event' | 'edge_context';
    source_id: string;
    text: string;
    embedding: Float32Array | number[];
  }): string {
    const vec = params.embedding instanceof Float32Array
      ? params.embedding
      : new Float32Array(params.embedding);
    if (vec.length !== this.dimension) {
      throw new Error(
        `Embedding dimension mismatch: expected ${this.dimension}, got ${vec.length}`
      );
    }

    const id = ulid();
    const buffer = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
    const replaceTxn = this.db.transaction(() => {
      const existing = this.getBySourceStmt.all(
        params.source_type, params.source_id, this.namespace
      ) as Array<{ id: string }>;
      for (const row of existing) {
        if (this.vecEnabled && this.deleteVecStmt) this.deleteVecStmt.run(row.id);
        this.deleteEmbeddingStmt.run(row.id, this.namespace);
      }
      this.insertEmbeddingStmt.run({
        id,
        source_type: params.source_type,
        source_id: params.source_id,
        text: params.text,
        namespace: this.namespace,
      });
      if (this.vecEnabled && this.insertVecStmt) this.insertVecStmt.run(id, buffer);
    });
    replaceTxn.immediate();
    return id;
  }

  /**
   * The embed-input text currently stored for a source — but ONLY when it is
   * backed by a live vector row. Lets the auto-embed hook skip re-embedding when
   * the text is unchanged, without the risk of leaving a node permanently
   * without a vector. Returns null when there is no row, more than one row
   * (ambiguous — re-embed to self-heal), or the metadata row exists but its
   * vector is missing (self-heal). Namespace-scoped via getBySourceStmt.
   */
  getStoredEmbedText(sourceType: string, sourceId: string): string | null {
    const rows = this.getBySourceStmt.all(
      sourceType, sourceId, this.namespace
    ) as Array<{ id: string; text: string }>;
    if (rows.length !== 1) return null;
    const { id, text } = rows[0];
    if (this.vecEnabled && (!this.hasVecStmt || !this.hasVecStmt.get(id))) return null;
    return text;
  }

  /**
   * Source IDs in this namespace that have a LIVE vector (a metadata row whose
   * `id` also exists in vec_embeddings). The set the reembed backfill subtracts
   * from "all nodes" to find what still needs embedding — a metadata row without
   * a vec row counts as missing, so it gets re-embedded. Empty when vec is off.
   */
  liveSourceIds(sourceType: string): Set<string> {
    if (!this.vecEnabled) return new Set();
    const rows = this.db.prepare(`
      SELECT e.source_id AS sid
      FROM embeddings e
      INNER JOIN vec_embeddings v ON v.id = e.id
      WHERE e.source_type = ? AND e.namespace = ?
    `).all(sourceType, this.namespace) as Array<{ sid: string }>;
    return new Set(rows.map(r => r.sid));
  }

  /**
   * The dimension baked into the existing vec_embeddings table (`float[N]`),
   * parsed from its CREATE statement — or null when vec is off / the table is
   * absent. The reembed guard compares this against the provider's dimension:
   * vec0 columns are fixed-width, so a model swap to a different dimension can't
   * INSERT and must rebuild the (namespace-shared) table rather than backfill.
   */
  tableDimension(): number | null {
    const row = this.db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'vec_embeddings'"
    ).get() as { sql: string | null } | undefined;
    const match = row?.sql?.match(/float\[(\d+)\]/i);
    return match ? Number(match[1]) : null;
  }

  removeBySource(sourceType: string, sourceId: string): number {
    const removeTxn = this.db.transaction(() => {
      const existing = this.getBySourceStmt.all(
        sourceType, sourceId, this.namespace
      ) as Array<{ id: string }>;

      for (const row of existing) {
        this.deleteEmbeddingStmt.run(row.id, this.namespace);
        if (this.vecEnabled && this.deleteVecStmt) {
          this.deleteVecStmt.run(row.id);
        }
      }

      return existing.length;
    });
    return removeTxn.immediate();
  }

  search(params: {
    embedding: Float32Array | number[];
    limit?: number;
    sourceType?: string;
    namespaces?: readonly string[];
  }): VectorSearchResult[] {
    if (!this.vecEnabled) {
      return [];
    }

    const vec = params.embedding instanceof Float32Array
      ? params.embedding
      : new Float32Array(params.embedding);
    const buffer = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
    const limit = params.limit ?? 5;

    // Multi-scope path when caller passes multiple namespaces or wildcard '*'
    const nsList = params.namespaces && params.namespaces.length > 0 ? params.namespaces : null;
    if (nsList && (nsList.length > 1 || nsList[0] !== this.namespace)) {
      const isWildcard = nsList.includes('*');
      const hasType = Boolean(params.sourceType && params.sourceType !== 'all');
      const whereParts: string[] = [];
      const args: unknown[] = [buffer];

      if (hasType) {
        whereParts.push('e.source_type = ?');
        args.push(params.sourceType);
      }
      if (!isWildcard) {
        const clauses: string[] = [];
        for (const scope of nsList) {
          if (scope.endsWith('*')) {
            const prefix = scope.slice(0, -1)
              .replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
            clauses.push(`e.namespace LIKE ? ESCAPE '\\'`);
            args.push(`${prefix}%`);
          } else {
            clauses.push('e.namespace = ?');
            args.push(scope);
          }
        }
        whereParts.push(`(${clauses.join(' OR ')})`);
      }
      args.push(limit);

      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
      const rows = this.db.prepare(`
        SELECT e.id, vec_distance_cosine(v.embedding, ?) AS distance,
               e.source_type, e.source_id, e.text, e.namespace
        FROM embeddings e
        INNER JOIN vec_embeddings v ON v.id = e.id
        ${whereSql}
        ORDER BY distance ASC
        LIMIT ?
      `).all(...args) as Array<{
        id: string;
        distance: number;
        source_type: string;
        source_id: string;
        text: string;
        namespace: string;
      }>;

      return rows.map(r => ({
        id: r.id,
        source_type: r.source_type,
        source_id: r.source_id,
        text: r.text,
        distance: r.distance,
        namespace: r.namespace,
      }));
    }

    let results: Array<{ id: string; distance: number }>;

    if (params.sourceType && params.sourceType !== 'all' && this.searchByTypeStmt) {
      results = this.searchByTypeStmt.all(buffer, this.namespace, params.sourceType, limit) as unknown as Array<{ id: string; distance: number }>;
    } else if (this.searchAllStmt) {
      results = this.searchAllStmt.all(buffer, this.namespace, limit) as unknown as Array<{ id: string; distance: number }>;
    } else {
      return [];
    }

    const output: VectorSearchResult[] = [];

    for (const row of results) {
      const meta = this.getMetaByIdStmt.get(row.id, this.namespace) as {
        id: string;
        source_type: string;
        source_id: string;
        text: string;
        namespace?: string;
      } | undefined;
      if (meta) {
        output.push({
          id: meta.id,
          source_type: meta.source_type,
          source_id: meta.source_id,
          text: meta.text,
          distance: row.distance,
          namespace: meta.namespace ?? this.namespace,
        });
      }
    }

    return output;
  }
}
