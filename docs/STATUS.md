# Engram — Project Status Report (`v3.3.0`)

**Date:** 2026-12-15
**Release** `@kooroot/engram@3.3.0` · [Changelog](../CHANGELOG.md) · [Upgrade instructions](../README.md#upgrading)
**Repo:** https://github.com/kooroot/Engram

---

## Executive Summary

Engram v3.3 bundles an offline multilingual search model with no additional runtime packages. Fresh onboarding preselects local search, and `engram onboard --local` indexes an existing data directory. Project-aware prompt hooks limit automatic recall to active project links when a working directory is known.

Engram scopes reads to the selected namespace, supports version-checked edits and includes project decisions in agent briefs. The CLI streams JSON exports, validates imports in temporary SQLite storage and checks event metadata and journal truncation per namespace.

---

## Architecture Overview (v3.3)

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
                                          │ node:sqlite (Node) / bun:sqlite (Bun) │
                                          │ WAL + FTS5 (012) + sqlite-vec         │
                                          │ Migrations 001..017 (zero-downtime)   │
                                          └───────────────────────────────────────┘
```

---

## Codebase Inventory (`v3.3.0`)

| Dimension | Value |
| :--- | :--- |
| TypeScript source files (`src/`) | **94** |
| SQL migrations (`src/db/migrations/`) | **17** (`001`–`017`, atomic `BEGIN IMMEDIATE` execution) |
| Tests (`tests/`) | Bun and Node runtime suites plus strict `tsc`. Build the CLI before running them. |
| MCP tools | **10** (7 upgraded core tools + `engram_context_brief`, `engram_handoff_pack`, `engram_pin_rule`) |
| REST endpoints | **23+** (scoped read/export/import + write/handoff/brief/pin-rule/usage + OAuth 2.1 `/authorize`, `/token`, `/revoke`, `/register` + `/mcp`) |
| Runtime SQLite driver | Native `node:sqlite` under Node and `bun:sqlite` under Bun, with `sqlite-vec` support and no third-party native SQLite binding |
| Service & Policy framework | **Effect v4** (`effect@4.2.1` `Context.Service`, `Schema.TaggedError`, `Layer`) |
| CI & Package exports | GitHub Actions CI (`typecheck`, `build`, Bun + Node tests) + standalone CLI (`engram`) + library exports (`.`, `./effect`, `./policy`, `./auth`, `./api`, `./mcp`, `./db`) |

---

## Major Upgrades Completed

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
3. **Durable memory preservation:** `runMaintenance()` protects `rule`, `preference`, `project`, `decision` and nodes linked to active peers. Eligible memories decay at most once per day. Check `maintenance --dry-run` before archiving orphans. Archived nodes can be restored with `mutate_state { op: "unarchive" }`.
4. **Scope, Transport & OAuth security:** Every REST GET/export/import/write endpoint and MCP tool enforces `PolicyHook`; `tokens.yaml` load errors, empty `ENGRAM_API_TOKEN`, and unauthenticated non-loopback binds fail closed; CORS defaults to disabled with `Origin` + `Host` DNS-rebinding guards; per-agent MCP session caps prevent cross-agent eviction DoS; OAuth tokens (`015` & `016`) persist as SHA-256 digests with refresh family reuse revocation, live client scope re-derivation, `/revoke`, and SQLite-persisted DCR clients; idempotency keys (`017`) are namespace-scoped with SHA-256 request payload verification.
