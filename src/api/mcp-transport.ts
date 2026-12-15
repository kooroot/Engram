/**
 * Remote Streamable HTTP MCP transport handler (`POST/GET/DELETE /mcp`)
 * mounted directly on Engram's Hono server (plan §4.1, Phase 2).
 *
 * Uses MCP SDK's `WebStandardStreamableHTTPServerTransport` so it works
 * identically across Bun (`Bun.serve`) and Node (`@hono/node-server`) with
 * zero Node-specific stream shims.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Context as HonoContext } from 'hono';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { EngramCore } from '../service.js';
import { createMcpServerForCaller } from '../server.js';
import type { CallerContext, PolicyHookService } from '../policy/index.js';
import type { ToolModule } from '../tools/index.js';

interface McpSessionEntry {
  readonly sessionId: string;
  readonly ownerAgentId: string;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly server: McpServer;
  lastTouchedAt: number;
}

export interface StreamableMcpHandlerOptions {
  readonly core: EngramCore;
  readonly policy?: PolicyHookService;
  readonly extraModules?: ReadonlyArray<ToolModule>;
  /** Force JSON responses instead of SSE streams (useful for stateless/proxy clients). */
  readonly enableJsonResponse?: boolean;
  /** Disable stateful sessions (every request runs in an ephemeral stateless transport). */
  readonly stateless?: boolean;
  /** Max concurrent stateful sessions globally. Default 200. */
  readonly maxSessions?: number;
  /** Max concurrent stateful sessions per agent (prevents cross-agent eviction DoS). Default 20. */
  readonly maxSessionsPerAgent?: number;
  /** Session idle timeout in ms. Default 30 minutes. */
  readonly sessionIdleMs?: number;
}

function isInitializeMessage(body: unknown): boolean {
  if (!body) return false;
  if (Array.isArray(body)) {
    return body.some(item => item && typeof item === 'object' && (item as { method?: unknown }).method === 'initialize');
  }
  return typeof body === 'object' && (body as { method?: unknown }).method === 'initialize';
}

export class StreamableMcpRouter {
  private readonly sessions = new Map<string, McpSessionEntry>();
  private readonly requestCallerStorage = new AsyncLocalStorage<CallerContext>();
  private readonly maxSessions: number;
  private readonly maxSessionsPerAgent: number;
  private readonly sessionIdleMs: number;

  constructor(private readonly opts: StreamableMcpHandlerOptions) {
    this.maxSessions = opts.maxSessions ?? 200;
    this.maxSessionsPerAgent = opts.maxSessionsPerAgent ?? 20;
    this.sessionIdleMs = opts.sessionIdleMs ?? 30 * 60_000;
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  async closeAll(): Promise<void> {
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(
      entries.map(async e => {
        try { await e.transport.close(); } catch { /* ignore */ }
        try { await e.server.close(); } catch { /* ignore */ }
      }),
    );
  }

  /**
   * Sweep expired idle sessions and enforce per-agent + global session bounds
   * without allowing one agent to evict another agent's active sessions (authz-13).
   * Returns `false` if the global pool is full and `agentId` has no sessions of its own to evict.
   */
  private prepareSessionSlot(agentId: string): boolean {
    const now = Date.now();
    for (const [id, entry] of this.sessions) {
      if (now - entry.lastTouchedAt > this.sessionIdleMs) {
        this.sessions.delete(id);
        void entry.transport.close().catch(() => {});
        void entry.server.close().catch(() => {});
      }
    }

    // Collect this agent's sessions in LRU order (Map iteration order)
    const ownKeys: string[] = [];
    for (const [id, entry] of this.sessions) {
      if (entry.ownerAgentId === agentId) ownKeys.push(id);
    }

    // Enforce per-agent cap by evicting ONLY this agent's oldest sessions
    while (ownKeys.length >= this.maxSessionsPerAgent) {
      const evictId = ownKeys.shift()!;
      const entry = this.sessions.get(evictId);
      this.sessions.delete(evictId);
      if (entry) {
        void entry.transport.close().catch(() => {});
        void entry.server.close().catch(() => {});
      }
    }

    // Enforce global cap without evicting other agents' active sessions
    if (this.sessions.size >= this.maxSessions) {
      if (ownKeys.length > 0) {
        const evictId = ownKeys.shift()!;
        const entry = this.sessions.get(evictId);
        this.sessions.delete(evictId);
        if (entry) {
          void entry.transport.close().catch(() => {});
          void entry.server.close().catch(() => {});
        }
      } else {
        return false;
      }
    }
    return true;
  }

  async handle(c: HonoContext, caller: CallerContext): Promise<Response> {
    const method = c.req.method.toUpperCase();
    const sessionId = c.req.header('mcp-session-id')?.trim();

    // Existing stateful session path (POST / GET / DELETE)
    if (sessionId) {
      const existing = this.sessions.get(sessionId);
      if (!existing) {
        return c.json(
          { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found or expired' }, id: null },
          404,
        );
      }
      if (existing.ownerAgentId !== caller.agentId) {
        return c.json(
          { jsonrpc: '2.0', error: { code: -32003, message: 'Session belongs to a different agent' }, id: null },
          403,
        );
      }
      // Refresh LRU order
      existing.lastTouchedAt = Date.now();
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, existing);

      if (method === 'DELETE') {
        const res = await this.requestCallerStorage.run(caller, () =>
          existing.transport.handleRequest(c.req.raw),
        );
        this.sessions.delete(sessionId);
        try { await existing.server.close(); } catch { /* ignore */ }
        return res;
      }

      // Flow the current HTTP request's CallerContext (e.g. updated X-Engram-Task-Id)
      // through AsyncLocalStorage so stateful sessions never use a stale initialize-time snapshot.
      return this.requestCallerStorage.run(caller, () =>
        existing.transport.handleRequest(c.req.raw),
      );
    }

    // No session ID
    if (method === 'GET') {
      return c.json(
        { jsonrpc: '2.0', error: { code: -32000, message: 'Missing Mcp-Session-Id header for SSE stream' }, id: null },
        400,
      );
    }
    if (method === 'DELETE') {
      return c.json(
        { jsonrpc: '2.0', error: { code: -32000, message: 'Missing Mcp-Session-Id header' }, id: null },
        400,
      );
    }
    if (method !== 'POST') {
      return c.json(
        { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null },
        405,
      );
    }

    // Parse POST body once so we can decide stateful vs stateless cleanly
    let parsedBody: unknown;
    try {
      parsedBody = await c.req.json();
    } catch (err) {
      if (err instanceof Error && err.name === 'BodyLimitError') throw err;
      return c.json(
        { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error: invalid JSON' }, id: null },
        400,
      );
    }

    // Stateful initialize request (default unless explicitly configured stateless)
    if (!this.opts.stateless && isInitializeMessage(parsedBody)) {
      if (!this.prepareSessionSlot(caller.agentId)) {
        return c.json(
          { jsonrpc: '2.0', error: { code: -32000, message: 'Server busy: maximum active MCP sessions reached' }, id: null },
          503,
        );
      }
      const initCaller = caller;
      const server = createMcpServerForCaller(
        this.opts.core,
        () => this.requestCallerStorage.getStore() ?? initCaller,
        {
          policy: this.opts.policy,
          extraModules: this.opts.extraModules,
        },
      );

      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: this.opts.enableJsonResponse ?? true,
        onsessioninitialized: (newSessionId) => {
          this.sessions.set(newSessionId, {
            sessionId: newSessionId,
            ownerAgentId: caller.agentId,
            transport,
            server,
            lastTouchedAt: Date.now(),
          });
        },
        onsessionclosed: (closedId) => {
          this.sessions.delete(closedId);
        },
      });

      await server.connect(transport);
      return this.requestCallerStorage.run(caller, () =>
        transport.handleRequest(c.req.raw, { parsedBody }),
      );
    }

    // Stateless request (or stateless mode enabled)
    const server = createMcpServerForCaller(this.opts.core, caller, {
      policy: this.opts.policy,
      extraModules: this.opts.extraModules,
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw, { parsedBody });
    } finally {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    }
  }
}
