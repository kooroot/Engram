# Engram — Project Status Report (`v2.1.0`)

**Date:** 2026-12-15
**Version:** `@kooroot/engram@2.1.0`
**Repo:** https://github.com/kooroot/Engram

---

## Executive Summary

Engram v2 upgrades the battle-tested v0.5.4 local 3-tier knowledge graph engine into a **multi-agent Remote MCP memory hub** with **Effect v4 service boundaries**, **zero-native-compile SQLite (`bun:sqlite` + `node:sqlite`)**, **multi-scope reads**, **agent/role/task attribution**, **PolicyHook enforcement**, **OAuth 2.1**, and **cross-agent handoff packets** — while keeping 100% zero-downtime compatibility with existing `engram.db` files.

---

## Architecture Overview (v2)

```
┌──────────────────────────────┐  stdio   ┌───────────────────────────────────────┐
│ Local Agents (Claude Code,   │─────────▶│ MCP Server (10 tools + ToolModule[])  │
│ Codex CLI, Cursor, Gemini)   │          └───────────────────┬───────────────────┘
└──────────────────────────────┘                              │
┌──────────────────────────────┐  HTTPS   ┌───────────────────▼───────────────────┐
│ Cloud Agents (OpenAI Dots,   │──/mcp───▶│ Hono Edge: Streamable HTTP /mcp     │
│ Claude Duet, Grok, Manus)    │  OAuth   │ + OAuth 2.1 + tokens.yaml Resolver    │
└──────────────────────────────┘          │ + REST API (/api/*) + Rate Limit      │
                                          └───────────────────┬───────────────────┘
                                                              │ CallerContext
                                          ┌───────────────────▼───────────────────┐
                                          │ PolicyHook (Effect v4 Context.Service)│
                                          │ ScopeOnlyPolicyLive → PolicyGateLive  │
                                          └───────────────────┬───────────────────┘
                                                              │
                                          ┌───────────────────▼───────────────────┐
                                          │ EngramService (Effect v4 Layer)       │
                                          │ Multi-Scope Engine + Brief + Handoffs │
                                          │ Idempotency Guard + Attribution       │
                                          └───────────────────┬───────────────────┘
                                                              │ DbAdapter
                                          ┌───────────────────▼───────────────────┐
                                          │ bun:sqlite (primary) / node:sqlite    │
                                          │ WAL + FTS5 (012) + sqlite-vec         │
                                          │ Migrations 001..017 (zero-downtime)   │
                                          └───────────────────────────────────────┘
```

---

## Codebase Inventory (`v2.1.0`)

| Dimension | Value |
| :--- | :--- |
| TypeScript source files (`src/`) | **77** |
| SQL migrations (`src/db/migrations/`) | **17** (`001`–`017`, atomic `BEGIN IMMEDIATE` execution) |
| Test files (`tests/`) | **26** (all passing on both `bun test` / `bun:sqlite` and `vitest` / `node:sqlite`, plus full `src/` + `tests/` strict `tsc`) |
| MCP tools | **10** (7 upgraded core tools + `engram_context_brief`, `engram_handoff_pack`, `engram_pin_rule`) |
| REST endpoints | **23+** (scoped read/export/import + write/handoff/brief/pin-rule/usage + OAuth 2.1 `/authorize`, `/token`, `/revoke`, `/register` + `/mcp`) |
| Runtime SQLite driver | Native `bun:sqlite` (with automatic macOS custom libsqlite3 detection for `sqlite-vec` and WeakRef statement finalization on close) + `node:sqlite` fallback; `better-sqlite3` removed |
| Service & Policy framework | **Effect v4** (`effect@4.2.1` `Context.Service`, `Schema.TaggedError`, `Layer`) |
| CI & Package exports | GitHub Actions CI (`typecheck`, `build`, Bun + Node tests) + standalone CLI (`engram`) + library exports (`.`, `./effect`, `./policy`, `./auth`, `./api`, `./mcp`, `./db`) |

---

## v2 Upgrades Completed

| Phase | Deliverables | Status |
| :--- | :--- | :---: |
| **Phase 1: Schema, Attribution, Multi-Scope & Policy Seam** | Migrations `013_agent_attribution.sql` & `014_task_handoffs.sql`; `source_agent`/`task_id`/`agent_id`/`role` across `nodes`, `edges`, `events`, `node_history`, `usage_log`; multi-scope reads (`team:* > project:* > custom > global` + pinned `global` rules always first); `IdempotencyStore` & `HandoffStore`; `PolicyHook` (`ScopeOnlyPolicyLive`); `rule`/`preference` decay & archive exemption; `sha256` scope-isolated context cache; `ENGRAM_VERSION` from `package.json` | ✅ Done |
| **Phase 2: Remote Streamable HTTP MCP & Auth** | Upgraded `@modelcontextprotocol/sdk` (`1.32.2`); mounted `POST/GET/DELETE /mcp` (`WebStandardStreamableHTTPServerTransport` with stateful session ownership + stateless fallback); `~/.engram/tokens.yaml` per-agent `CallerResolver` (timing-safe SHA-256 compare); OAuth 2.1 (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/authorize`, `/token` with PKCE `S256`); `engram doctor --remote` & `docs/REMOTE_MCP.md` | ✅ Done |
| **Phase 3: Multi-Agent Tools, Effect v4 & `bun:sqlite`** | Implemented `engram_context_brief`, `engram_handoff_pack`, `engram_pin_rule`; pinned-rule priority in `ContextBuilder`; thin `DbAdapter` (`src/db/driver.ts`) replacing `better-sqlite3` with `bun:sqlite` (+ `node:sqlite` fallback) and `sqlite-vec` verified; Effect v4 `EngramService` + `ToolRegistry` Layers (`src/effect/index.ts`) | ✅ Done |
| **Phase 4: Orchestrator Readiness & Package Exports** | Added REST `POST /api/mutate`, `/api/link`, `/api/log`, `/api/handoff`, `GET /api/handoff/:taskId`, `POST /api/brief`, `POST /api/pin-rule`, `GET /api/usage` (`by_agent`); pluggable `ToolModule` interface for mounting `hub_*` modules onto `/mcp`; clean library barrel (`src/public.ts`) + `package.json` `exports` map; updated `docs/STATUS.md`, `CLAUDE.md`, `docs/REMOTE_MCP.md`, `.env.example` | ✅ Done |

---

## Measured Performance (`bun scripts/bench-perf.ts`, `bun:sqlite`, 5,000 nodes / 6,000 edges / 10,000 events)

| Workload | Mean | p50 | p95 |
| :--- | ---: | ---: | ---: |
| `createEngramCore` (open + migrate + prepare) | 1.37 ms | 1.43 ms | 1.84 ms |
| `eventLog.append` (`BEGIN IMMEDIATE` + SHA-256 chain) | 0.054 ms | 0.045 ms | 0.068 ms |
| `mutate`: update x1 | 0.248 ms | 0.171 ms | 0.314 ms |
| `mutate`: create x1 (fresh name, Tier 1 dedup scan) | 1.30 ms | 1.18 ms | 1.96 ms |
| `mutate`: create x10 batch | 3.82 ms | 3.62 ms | 4.70 ms |
| `link`: create x5 batch | 0.315 ms | 0.318 ms | 0.356 ms |
| `traverseGraph`: hub depth=2 both | 0.391 ms | 0.367 ms | 1.06 ms |
| `searchNodes` (FTS5 BM25) | 3.75 ms | 3.73 ms | 4.01 ms |
| `getContext`: topic (graph) | 5.11 ms | 5.06 ms | 5.65 ms |
| `runMaintenance` (decay / archive / orphan) | 2.31 ms | 2.28 ms | 2.84 ms |
| `getNodeHistory` read | 0.026 ms | 0.024 ms | 0.035 ms |

---

## Operational & Safety Invariants

1. **No automatic `VACUUM`:** `nodes_fts` is rowid-keyed to `nodes.rowid` (`012_conditional_fts_triggers.sql`). Never run `VACUUM` without rebuilding `nodes_fts` in the same transaction.
2. **Concurrent write & migration safety:** `initMainDb()`/`initVecDb()` set `busy_timeout = 10000` before `journal_mode = WAL` and run pending migrations atomically inside `BEGIN IMMEDIATE` (with `SQLITE_BUSY` retry); `StateTree.mutate()`, `StateTree.link()`, `StateTree.mergeNodes()`, `VectorStore.store()`, and `EventLog.append()` all use `BEGIN IMMEDIATE`.
3. **Rule & Preference preservation:** `runMaintenance()` explicitly skips `type IN ('rule', 'preference')` during confidence decay, low-confidence archival, and orphan archival, and computes excess-day decay past `archiveInactiveDays` (no 90-day cliff).
4. **Scope, Transport & OAuth security:** Every REST GET/export/import/write endpoint and MCP tool enforces `PolicyHook`; `tokens.yaml` load errors, empty `ENGRAM_API_TOKEN`, and unauthenticated non-loopback binds fail closed; CORS defaults to disabled with `Origin` + `Host` DNS-rebinding guards; per-agent MCP session caps prevent cross-agent eviction DoS; OAuth tokens (`015` & `016`) persist as SHA-256 digests with refresh family reuse revocation, live client scope re-derivation, `/revoke`, and SQLite-persisted DCR clients; idempotency keys (`017`) are namespace-scoped with SHA-256 request payload verification.
