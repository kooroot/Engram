import { createHash } from 'node:crypto';
import type { DbAdapter } from './driver.js';
import type { EventRow } from '../types/index.js';

export interface EventHead {
  last_id: number;
  digest: string;
}

export function contentChecksum(previous: string, content: string): string {
  return createHash('sha256').update(previous).update(content).digest('hex');
}

/** A fixed field order and JSON framing distinguish null, empty and adjacent strings. */
export function rowDigest(previous: string, row: EventRow): string {
  return createHash('sha256').update(JSON.stringify([
    previous, row.namespace, row.id, row.timestamp, row.type, row.source,
    row.session_id, row.content, row.state_ref, row.agent_id, row.role, row.task_id, row.checksum,
  ])).digest('hex');
}

export function eventRows(db: DbAdapter, namespace: string): IterableIterator<EventRow> {
  return db.prepare('SELECT * FROM events WHERE namespace = ? ORDER BY id')
    .iterate(namespace) as IterableIterator<EventRow>;
}

function scan(db: DbAdapter, namespace: string): EventHead & { brokenAt?: number } {
  let previous = '';
  let digest = '';
  let lastId = 0;
  for (const row of eventRows(db, namespace)) {
    if (row.checksum !== contentChecksum(previous, row.content)) {
      return { last_id: lastId, digest, brokenAt: row.id };
    }
    previous = row.checksum;
    digest = rowDigest(digest, row);
    lastId = row.id;
  }
  return { last_id: lastId, digest };
}

export function hasEventHeads(db: DbAdapter): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'event_heads'").get();
}

/**
 * Establish a baseline for the current contents only once, under the writer lock.
 * A missing head in an initialized store is a verification failure, never re-sealed.
 * The heads live in the same transaction/backup as the journal. They cannot detect
 * a wholesale rollback of the database or a party able to recompute both tables.
 */
export function initializeEventHeads(db: DbAdapter): void {
  if (hasEventHeads(db)) return;
  db.transaction(() => {
    if (hasEventHeads(db)) return;
    db.exec(`CREATE TABLE event_heads (
      namespace TEXT PRIMARY KEY,
      last_id INTEGER NOT NULL,
      digest TEXT NOT NULL
    ) WITHOUT ROWID`);
    const save = db.prepare('INSERT INTO event_heads (namespace, last_id, digest) VALUES (?, ?, ?)');
    const scopes = db.prepare('SELECT DISTINCT namespace FROM events').all() as { namespace: string }[];
    for (const { namespace } of scopes) {
      const head = scan(db, namespace);
      if (head.brokenAt !== undefined) throw new Error(`Invalid event checksum at #${head.brokenAt} in ${namespace}`);
      save.run(namespace, head.last_id, head.digest);
    }
  }).immediate();
}

interface Verification {
  valid: boolean;
  brokenAt?: number;
  unsealed?: boolean;
}

export function verifyEventIntegrity(db: DbAdapter, namespace: string): Verification {
  // A consistent read snapshot prevents a concurrent append from looking like a deletion.
  return db.transaction(() => {
    const actual = scan(db, namespace);
    if (actual.brokenAt !== undefined) return { valid: false, brokenAt: actual.brokenAt };
    if (!hasEventHeads(db)) return { valid: true, unsealed: true };
    const head = db.prepare('SELECT last_id, digest FROM event_heads WHERE namespace = ?').get(namespace) as EventHead | undefined;
    if (!head && actual.last_id === 0) return { valid: true };
    if (head?.last_id !== actual.last_id || head.digest !== actual.digest) {
      return { valid: false, brokenAt: head?.last_id ?? actual.last_id };
    }
    return { valid: true };
  })();
}

/** Include namespaces whose final event was removed. Check unsealed
 * journals too, without modifying the file during diagnostics or restore. */
export function verifyJournal(db: DbAdapter): Verification & { namespace?: string } {
  return db.transaction(() => {
    const sealed = hasEventHeads(db);
    const scopes = db.prepare(sealed
      ? 'SELECT namespace FROM events UNION SELECT namespace FROM event_heads'
      : 'SELECT DISTINCT namespace FROM events').all() as { namespace: string }[];
    for (const { namespace } of scopes) {
      const result = verifyEventIntegrity(db, namespace);
      if (!result.valid) return { ...result, namespace };
    }
    return { valid: true, unsealed: !sealed && scopes.length > 0 };
  })();
}
