# CLAUDE.md — Project Engram v3 Architecture & Engineering Guide

## Overview

**Engram (`@kooroot/engram` v3)** is an AI-native persistent multi-agent memory hub built on a **State-Transition Knowledge Graph** (not files, not document RAG). It runs both as a standalone CLI/MCP package and as a composable Effect v4 library for multi-agent orchestrators.

## Core Architecture (3-Tier Storage + Multi-Agent Hub)

1. **Event log (`events`, `event_heads`)** — Per-namespace content chain and cumulative SHA-256 digest over every event field. Event writes and head updates share one transaction (`src/db/event-log.ts`, `src/db/event-integrity.ts`).
2. **Cognitive State Tree (`nodes`, `edges`, `node_history`, `nodes_fts`)** — Mutable "compiled truth" updated atomically via `mutate_state` / `link_entities` / `merge_nodes` with `BEGIN IMMEDIATE` locks, exact-name write deduplication, review-only fuzzy/semantic suggestions, conditional FTS5 triggers (`012`), and per-node history retention caps (`src/db/state-tree.ts`).
3. **Semantic Vector Store (`embeddings`, `vec_embeddings`)** — Separate SQLite file (`engram-vec.db`) backed by `sqlite-vec` with batched auto-embedding and skip-unchanged guard (`src/db/vector-store.ts`).
4. **Multi-Agent Coordination (`idempotency_keys`, `task_handoffs`, `usage_log`, `oauth_tokens`, `oauth_dynamic_clients`)** — Namespace-scoped idempotency with SHA-256 payload verification (`src/db/idempotency.ts`, migrations `014` & `017`), structured cross-agent handoff packets (`src/db/handoffs.ts`), per-agent token usage attribution (`src/db/usage-log.ts`), and SQLite-persisted hashed OAuth 2.1 tokens with family reuse revocation & persisted DCR clients (`src/db/oauth-tokens.ts`, migrations `015` & `016`).

## Layered Structure

| Layer | Location | Responsibility |
| :--- | :--- | :--- |
| **Transport Edge** | `src/index.ts`, `src/server.ts`, `src/api/index.ts`, `src/api/mcp-transport.ts` | Local `stdio` MCP (`engram mcp`), Remote Streamable HTTP MCP (`POST/GET/DELETE /mcp`), and Hono REST API (`/api/*`). |
| **Auth & Caller Layer** | `src/auth/tokens.ts`, `src/auth/oauth.ts`, `src/db/oauth-tokens.ts` | `~/.engram/tokens.yaml` per-agent token → `CallerContext` mapping + SQLite-persisted OAuth 2.1 (`/.well-known/*`, `/authorize` fail-closed on public URL without secret, `/token` PKCE `S256` + rotating `refresh_token`, strict `/register` URI validation & caps). |
| **Policy Seam (Effect v4)** | `src/policy/index.ts` | `PolicyHook` (`Context.Service("engram/PolicyHook")`) + `EngramPolicyError` (`SCOPE_DENIED`, `POLICY_DENIED`, `APPROVAL_REQUIRED`). Ships with `ScopeOnlyPolicyLive`; swap in `PolicyGateLive` without modifying Engram. |
| **Effect Service Layer** | `src/effect/index.ts` | `EngramService` (`Context.Service("engram/EngramService")`) + `ToolRegistry` (`Layer.merge` pluggable `ToolModule`s for external `hub_*` orchestrator tools). |
| **MCP Tools (10)** | `src/tools/*` | 7 core tools (`get_context`, `mutate_state`, `link_entities`, `query_engram`, `search_memory`, `log_event`, `merge_nodes`) + 3 multi-agent tools (`engram_context_brief`, `engram_handoff_pack`, `engram_pin_rule`). |
| **Core Service & Engine** | `src/service.ts`, `src/engine/*` | Multi-scope conflict resolution (`scopes.ts`), context & brief builders (`context-builder.ts`), batched BFS (`graph-traversal.ts`), idempotent decay (`maintenance.ts`), Tier 1/2 dedup (`dedup.ts`, `dedup-scan.ts`), scope-isolated LRU cache (`cache.ts`). |
| **SQLite Driver** | `src/db/driver.ts`, `src/db/index.ts` | Zero-native-compile `DbAdapter`: `node:sqlite` on Node and `bun:sqlite` on Bun, with `sqlite-vec` loading for each runtime. |

## Development Commands

```bash
bun run typecheck          # tsc -p tsconfig.typecheck.json --noEmit (src/ + tests/)
bun run build              # prepare/verify bundled model, tsc and copy SQL migrations before CLI tests
bun run test               # bun test (unit and integration)
bun run test:node          # Vitest + node:sqlite
bun run bench              # run scripts/bench-perf.ts hot-path benchmarks
bun dist/index.js doctor --remote   # verify driver, DB integrity, tokens.yaml, OAuth 2.1, /mcp
bun dist/index.js serve             # launch Streamable HTTP /mcp + REST server
```

## Local semantic model

`scripts/prepare-local-model.mjs` verifies the two upstream SHA-256 digests and builds the read-only token index in `models/`. It verifies all 250,000 token/vector pairs before packaging. Published clients do no model fetching. Keep input tokenization, the index identity and the model notice in sync when changing the weights. Use a fresh vector file for a different embedding space.

## Critical Invariants (DO NOT BREAK)

1. **NEVER auto-run `VACUUM`:** `nodes_fts` is explicitly keyed by `nodes.rowid` (`012_conditional_fts_triggers.sql`). Running `VACUUM` can renumber implicit rowids and desync FTS triggers unless `nodes_fts` is rebuilt inside the same transaction.
2. **Preserve `BEGIN IMMEDIATE` on all writes & migrations:** `initMainDb()`/`initVecDb()` set `busy_timeout = 10000` before `journal_mode = WAL` and run pending migrations inside `BEGIN IMMEDIATE`; `StateTree.mutate()`, `StateTree.link()`, `StateTree.mergeNodes()`, `VectorStore.store()`, and `EventLog.append()` must acquire write locks at transaction start (`txn.immediate()`) to prevent `SQLITE_BUSY_SNAPSHOT` failures under concurrent Remote MCP writers.
3. **Keep durable memory active.** Maintenance protects `rule`, `preference`, `project`, `decision` and both ends of live links to other active nodes. Reads never update retention timestamps. Preview and apply must agree.
4. **Multi-scope read priority:** `team:*` > `project:*` > custom > `global`, EXCEPT `type = 'rule'` pinned in `global` is always retained and ranked first in `buildContext` / `buildContextBrief` (exempt from `maxPerType`).
5. **Keep `EngineCache` scope-isolated:** Context cache keys must use SHA-256 including sorted `readScopes`, and writes must invalidate node IDs, the target namespace and all matching wildcard scopes.
6. **Exact `changes()` under `bun:sqlite`:** `BunSqliteAdapter` queries `SELECT changes()` when `res.changes > 1` so FTS5 trigger shadow-table writes never inflate reported DML row counts.
7. **Keep `src/public.ts` side-effect-free:** CLI entrypoint lives in `src/index.ts`; library consumers import `src/public.ts` (and subpath exports `./effect`, `./policy`, `./auth`, `./api`, `./mcp`, `./db`).
