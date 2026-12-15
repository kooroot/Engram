import { scopeWhere } from './scopes.js';
import { monotonicFactory } from 'ulid';
import type { DbAdapter, DbStatement } from './driver.js';
import type { HandoffStatus, TaskHandoff } from '../types/index.js';

const nextUlid = monotonicFactory();

interface HandoffRow {
  id: string;
  task_id: string;
  namespace: string;
  from_agent: string;
  from_role: string | null;
  to_role: string | null;
  status: HandoffStatus;
  summary: string;
  artifacts_json: string;
  open_issues_json: string;
  created_at: string;
}

export interface WriteHandoffInput {
  task_id: string;
  namespace: string;
  from_agent: string;
  from_role?: string | null;
  to_role?: string | null;
  status?: HandoffStatus;
  summary: string;
  artifacts?: unknown[];
  open_issues?: unknown[];
}

function safeParseJsonArray(raw: string): unknown[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function handoffFromRow(row: HandoffRow): TaskHandoff {
  return {
    id: row.id,
    task_id: row.task_id,
    namespace: row.namespace,
    from_agent: row.from_agent,
    from_role: row.from_role,
    to_role: row.to_role,
    status: row.status,
    summary: row.summary,
    artifacts: safeParseJsonArray(row.artifacts_json),
    open_issues: safeParseJsonArray(row.open_issues_json),
    created_at: row.created_at,
  };
}

const MAX_HANDOFF_JSON_BYTES = 128 * 1024;

/**
 * Storage for cross-agent task handoff packets (`task_handoffs`, migration 014).
 */
export class HandoffStore {
  private readonly insertStmt: DbStatement;
  private readonly getByIdStmt: DbStatement;

  constructor(private readonly db: DbAdapter) {
    this.insertStmt = db.prepare(`
      INSERT INTO task_handoffs
        (id, task_id, namespace, from_agent, from_role, to_role, status, summary, artifacts_json, open_issues_json)
      VALUES
        (@id, @task_id, @namespace, @from_agent, @from_role, @to_role, @status, @summary, @artifacts_json, @open_issues_json)
    `);
    this.getByIdStmt = db.prepare('SELECT * FROM task_handoffs WHERE id = ?');
  }

  write(input: WriteHandoffInput): TaskHandoff {
    const artifactsJson = JSON.stringify(input.artifacts ?? []);
    const openIssuesJson = JSON.stringify(input.open_issues ?? []);
    if (
      Buffer.byteLength(artifactsJson, 'utf8') > MAX_HANDOFF_JSON_BYTES
      || Buffer.byteLength(openIssuesJson, 'utf8') > MAX_HANDOFF_JSON_BYTES
    ) {
      throw new Error(`Handoff artifacts/open_issues exceed maximum serialized size (${MAX_HANDOFF_JSON_BYTES} bytes)`);
    }
    const id = nextUlid();
    this.insertStmt.run({
      id,
      task_id: input.task_id,
      namespace: input.namespace,
      from_agent: input.from_agent,
      from_role: input.from_role ?? null,
      to_role: input.to_role ?? null,
      status: input.status ?? 'handoff',
      summary: input.summary,
      artifacts_json: artifactsJson,
      open_issues_json: openIssuesJson,
    });
    const row = this.getByIdStmt.get(id) as HandoffRow;
    return handoffFromRow(row);
  }

  getById(id: string): TaskHandoff | null {
    const row = this.getByIdStmt.get(id) as HandoffRow | undefined;
    return row ? handoffFromRow(row) : null;
  }

  getLatest(taskId: string, scopes?: readonly string[]): TaskHandoff | null {
    const rows = this.listByTask(taskId, scopes, 1);
    return rows[0] ?? null;
  }

  listByTask(taskId: string, scopes?: readonly string[], limit: number = 10): TaskHandoff[] {
    if (!scopes || scopes.length === 0 || scopes.includes('*')) {
      const rows = this.db.prepare(
        'SELECT * FROM task_handoffs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?'
      ).all(taskId, limit) as HandoffRow[];
      return rows.map(handoffFromRow);
    }
    const { clause: sql, params } = scopeWhere(scopes);
    const rows = this.db.prepare(
      `SELECT * FROM task_handoffs WHERE task_id = ? AND ${sql} ORDER BY created_at DESC, rowid DESC LIMIT ?`
    ).all(taskId, ...params, limit) as HandoffRow[];
    return rows.map(handoffFromRow);
  }

  listRecent(scopes?: readonly string[], limit: number = 10): TaskHandoff[] {
    if (!scopes || scopes.length === 0 || scopes.includes('*')) {
      const rows = this.db.prepare(
        'SELECT * FROM task_handoffs ORDER BY created_at DESC, rowid DESC LIMIT ?'
      ).all(limit) as HandoffRow[];
      return rows.map(handoffFromRow);
    }
    const { clause: sql, params } = scopeWhere(scopes);
    const rows = this.db.prepare(
      `SELECT * FROM task_handoffs WHERE ${sql} ORDER BY created_at DESC, rowid DESC LIMIT ?`
    ).all(...params, limit) as HandoffRow[];
    return rows.map(handoffFromRow);
  }
}
