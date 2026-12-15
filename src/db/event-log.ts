import {
  contentChecksum, initializeEventHeads, rowDigest, verifyEventIntegrity, type EventHead,
} from './event-integrity.js';
import type { DbAdapter, DbStatement } from './driver.js';
import type { Event, EventType, EventSource, EventRow } from '../types/index.js';
import { eventFromRow } from '../types/index.js';

type Stmt = DbStatement;
type NewEvent = Pick<Event, 'type' | 'source' | 'content'> &
  Partial<Pick<Event, 'timestamp' | 'session_id' | 'state_ref' | 'agent_id' | 'role' | 'task_id'>>;
type Tail = EventHead & { checksum: string };

export class EventLog {
  private namespace: string;

  private insertStmt: Stmt;
  private getByIdStmt: Stmt;
  private getLastStmt: Stmt;
  private queryByTypeStmt: Stmt;
  private queryBySessionStmt: Stmt;
  private queryRecentStmt: Stmt;
  private readHead: Stmt;
  private saveHead: Stmt;
  private queryByTaskStmt: Stmt;
  private queryByAgentStmt: Stmt;
  private appendTxn: (params: NewEvent) => Event;

  constructor(private db: DbAdapter, namespace: string = 'default') {
    this.namespace = namespace;

    initializeEventHeads(db);
    this.readHead = db.prepare('SELECT last_id, digest FROM event_heads WHERE namespace = ?');
    this.saveHead = db.prepare(`
      INSERT INTO event_heads (namespace, last_id, digest) VALUES (?, ?, ?)
      ON CONFLICT(namespace) DO UPDATE SET last_id = excluded.last_id, digest = excluded.digest
    `);
    this.insertStmt = db.prepare(`
      INSERT INTO events (type, source, session_id, content, state_ref, checksum, namespace, agent_id, role, task_id, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, coalesce(?, strftime('%Y-%m-%dT%H:%M:%f','now')))
      RETURNING *
    `);

    // All reads scoped by namespace so per-namespace checksum chains stay independent
    this.getByIdStmt = db.prepare('SELECT * FROM events WHERE id = ? AND namespace = ?');
    this.getLastStmt = db.prepare('SELECT id, checksum FROM events WHERE namespace = ? ORDER BY id DESC LIMIT 1');
    this.queryByTypeStmt = db.prepare('SELECT * FROM events WHERE type = ? AND namespace = ? ORDER BY id DESC LIMIT ?');
    this.queryBySessionStmt = db.prepare('SELECT * FROM events WHERE session_id = ? AND namespace = ? ORDER BY id ASC');
    this.queryRecentStmt = db.prepare('SELECT * FROM events WHERE namespace = ? ORDER BY id DESC LIMIT ?');
    this.queryByTaskStmt = db.prepare('SELECT * FROM events WHERE task_id = ? AND namespace = ? ORDER BY id DESC LIMIT ?');
    this.queryByAgentStmt = db.prepare('SELECT * FROM events WHERE agent_id = ? AND namespace = ? ORDER BY id DESC LIMIT ?');

    // IMMEDIATE serializes writers. Inside a state-tree transaction this is a savepoint.
    this.appendTxn = db.transaction((params: NewEvent) => {
      const tail = this.tail();
      const row = this.insert(params, tail);
      this.saveHead.run(namespace, tail.last_id, tail.digest);
      return eventFromRow(row);
    }).immediate;
  }

  private tail(): Tail {
    const last = this.getLastStmt.get(this.namespace) as Pick<EventRow, 'id' | 'checksum'> | undefined;
    const head = this.readHead.get(this.namespace) as EventHead | undefined;
    if (last?.id !== head?.last_id) {
      throw new Error(`Event tail mismatch in ${this.namespace}. Run engram doctor before appending.`);
    }
    return { last_id: last?.id ?? 0, checksum: last?.checksum ?? '', digest: head?.digest ?? '' };
  }

  private insert(params: NewEvent, tail: Tail): EventRow {
    const content = JSON.stringify(params.content);
    const checksum = contentChecksum(tail.checksum, content);
    const row = this.insertStmt.all(
      params.type, params.source, params.session_id ?? null, content,
      params.state_ref ? JSON.stringify(params.state_ref) : null, checksum, this.namespace,
      params.agent_id ?? null, params.role ?? null, params.task_id ?? null, params.timestamp ?? null,
    )[0] as EventRow;
    tail.checksum = checksum;
    tail.last_id = row.id;
    tail.digest = rowDigest(tail.digest, row);
    return row;
  }

  append(params: NewEvent): Event {
    return this.appendTxn(params);
  }

  /** Consume a stream in one transaction, updating the committed head once. */
  appendImported(events: Iterable<Event>, ids: Map<number, number>): number {
    return this.db.transaction(() => {
      const tail = this.tail();
      let count = 0;
      for (const event of events) {
        ids.set(event.id, this.insert(event, tail).id);
        count++;
      }
      if (count) this.saveHead.run(this.namespace, tail.last_id, tail.digest);
      return count;
    }).immediate();
  }

  getById(id: number): Event | null {
    const row = this.getByIdStmt.get(id, this.namespace) as EventRow | undefined;
    return row ? eventFromRow(row) : null;
  }

  queryByType(type: EventType, limit: number = 50): Event[] {
    const rows = this.queryByTypeStmt.all(type, this.namespace, limit) as EventRow[];
    return rows.map(eventFromRow);
  }

  queryBySession(sessionId: string): Event[] {
    const rows = this.queryBySessionStmt.all(sessionId, this.namespace) as EventRow[];
    return rows.map(eventFromRow);
  }

  queryRecent(limit: number = 50): Event[] {
    const rows = this.queryRecentStmt.all(this.namespace, limit) as EventRow[];
    return rows.map(eventFromRow);
  }

  queryByTask(taskId: string, limit: number = 50): Event[] {
    const rows = this.queryByTaskStmt.all(taskId, this.namespace, limit) as EventRow[];
    return rows.map(eventFromRow);
  }

  queryByAgent(agentId: string, limit: number = 50): Event[] {
    const rows = this.queryByAgentStmt.all(agentId, this.namespace, limit) as EventRow[];
    return rows.map(eventFromRow);
  }

  verifyIntegrity(): { valid: boolean; brokenAt?: number } {
    return verifyEventIntegrity(this.db, this.namespace);
  }
}
