import { createHash } from 'node:crypto';
import type { DbAdapter, DbStatement } from './driver.js';
import type { Event, EventType, EventSource, EventRow } from '../types/index.js';
import { eventFromRow } from '../types/index.js';

type Stmt = DbStatement;

export class EventLog {
  private namespace: string;

  private insertStmt: Stmt;
  private getByIdStmt: Stmt;
  private getLastStmt: Stmt;
  private queryByTypeStmt: Stmt;
  private queryBySessionStmt: Stmt;
  private queryRecentStmt: Stmt;
  private verifyAllStmt: Stmt;
  private queryByTaskStmt: Stmt;
  private queryByAgentStmt: Stmt;
  private appendTxn: (params: {
    type: EventType;
    source: EventSource;
    session_id?: string;
    content: Record<string, unknown>;
    state_ref?: string[];
    agent_id?: string | null;
    role?: string | null;
    task_id?: string | null;
  }) => Event;

  constructor(private db: DbAdapter, namespace: string = 'default') {
    this.namespace = namespace;

    this.insertStmt = db.prepare(`
      INSERT INTO events (type, source, session_id, content, state_ref, checksum, namespace, agent_id, role, task_id)
      VALUES (@type, @source, @session_id, @content, @state_ref, @checksum, @namespace, @agent_id, @role, @task_id)
    `);

    // All reads scoped by namespace so per-namespace checksum chains stay independent
    this.getByIdStmt = db.prepare('SELECT * FROM events WHERE id = ? AND namespace = ?');
    this.getLastStmt = db.prepare('SELECT * FROM events WHERE namespace = ? ORDER BY id DESC LIMIT 1');
    this.queryByTypeStmt = db.prepare('SELECT * FROM events WHERE type = ? AND namespace = ? ORDER BY id DESC LIMIT ?');
    this.queryBySessionStmt = db.prepare('SELECT * FROM events WHERE session_id = ? AND namespace = ? ORDER BY id ASC');
    this.queryRecentStmt = db.prepare('SELECT * FROM events WHERE namespace = ? ORDER BY id DESC LIMIT ?');
    this.verifyAllStmt = db.prepare('SELECT * FROM events WHERE namespace = ? ORDER BY id ASC');
    this.queryByTaskStmt = db.prepare('SELECT * FROM events WHERE task_id = ? AND namespace = ? ORDER BY id DESC LIMIT ?');
    this.queryByAgentStmt = db.prepare('SELECT * FROM events WHERE agent_id = ? AND namespace = ? ORDER BY id DESC LIMIT ?');

    // C2 fix: Atomic read-last-checksum + insert prevents race conditions.
    // .immediate: acquire the write lock at BEGIN. This txn reads the last
    // event (for the checksum chain) then writes; a default DEFERRED txn would
    // start read-only and, under a concurrent writer in WAL mode, fail the
    // read→write upgrade with SQLITE_BUSY_SNAPSHOT — which busy_timeout does NOT
    // retry. Standalone append() (e.g. the MCP log_event tool) thus stays safe
    // with multiple clients on one DB file. When append() runs nested inside a
    // mutate/link/merge IMMEDIATE txn, the driver uses a SAVEPOINT and
    // ignores the mode, so that path is unchanged.
    this.appendTxn = db.transaction((params: {
      type: EventType;
      source: EventSource;
      session_id?: string;
      content: Record<string, unknown>;
      state_ref?: string[];
      agent_id?: string | null;
      role?: string | null;
      task_id?: string | null;
    }): Event => {
      const contentStr = JSON.stringify(params.content);
      const stateRefStr = params.state_ref ? JSON.stringify(params.state_ref) : null;

      // Per-namespace chain: read last event in THIS namespace
      const lastEvent = this.getLastStmt.get(this.namespace) as EventRow | undefined;
      const prevChecksum = lastEvent?.checksum ?? '';
      const checksum = createHash('sha256')
        .update(prevChecksum + contentStr)
        .digest('hex');

      const result = this.insertStmt.run({
        type: params.type,
        source: params.source,
        session_id: params.session_id ?? null,
        content: contentStr,
        state_ref: stateRefStr,
        checksum,
        namespace: this.namespace,
        agent_id: params.agent_id ?? null,
        role: params.role ?? null,
        task_id: params.task_id ?? null,
      });

      const row = this.getByIdStmt.get(result.lastInsertRowid, this.namespace) as EventRow;
      return eventFromRow(row);
    }).immediate;
  }

  append(params: {
    type: EventType;
    source: EventSource;
    session_id?: string;
    content: Record<string, unknown>;
    state_ref?: string[];
    agent_id?: string | null;
    role?: string | null;
    task_id?: string | null;
  }): Event {
    return this.appendTxn(params);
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
    const allEvents = this.verifyAllStmt.all(this.namespace) as EventRow[];
    let prevChecksum = '';

    for (const row of allEvents) {
      const expected = createHash('sha256')
        .update(prevChecksum + row.content)
        .digest('hex');

      if (row.checksum !== expected) {
        return { valid: false, brokenAt: row.id };
      }
      prevChecksum = row.checksum!;
    }

    return { valid: true };
  }
}
