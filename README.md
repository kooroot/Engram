<p align="center">
  <h1 align="center">Engram v3</h1>
  <p align="center">
    <strong>AI-native persistent multi-agent memory hub — knowledge graph, Remote Streamable HTTP MCP, Effect v4, zero-compile SQLite.</strong>
  </p>
  <p align="center">
    <a href="#quick-start">Quick Start</a> &middot;
    <a href="#interfaces">Interfaces</a> &middot;
    <a href="#remote-mcp--oauth-21">Remote MCP</a> &middot;
    <a href="#architecture">Architecture</a> &middot;
    <a href="#configuration">Configuration</a> &middot;
    <a href="#security-model">Security</a>
  </p>
</p>

---

Engram is a **local + remote MCP memory hub** that gives AI agents (Claude Code, Codex CLI, Gemini CLI and custom orchestrators) structured, persistent memory backed by a **State-Transition Knowledge Graph**. Engram separates the event log from mutable graph state. Each agent can update one fact while retaining version history and per-agent attribution.

```
Agent learns "Alice got promoted"
  → mutate_state({ op: "update", node_id: "alice", set: { role: "lead" } })
  → One row updated (BEGIN IMMEDIATE). Old value preserved in node_history. Event log chained.

Agent needs context about Alice across global + project scopes
  → engram_context_brief({ project: "hub", task_id: "task-42" })
  → Pinned Global Rules → Latest Task Handoff → Active Project Decisions & Graph Neighbors
```

## Why Engram v3?

| Problem | Traditional Approach | Engram v3 |
|---------|---------------------|-----------|
| Update a fact | Rewrite / summarize entire doc | `UPDATE nodes SET … WHERE id = ?` (atomic `BEGIN IMMEDIATE`) |
| Recall an entity | Embed + search + pray | Indexed graph lookup + batched BFS + FTS5 + `sqlite-vec` |
| Multilingual semantic search | Separate model server or API account | Bundled 256-dimensional Blink model, offline inference on the CPU |
| Multi-agent memory | Isolated per-tool siloes | Shared `global` + `project:*` + `team:*` scopes with `CallerContext` attribution |
| Cloud connectors | Local stdio only | Streamable HTTP `/mcp` + OAuth 2.1 (PKCE `S256`, rotating refresh, `/revoke`) + `tokens.yaml` |
| Native SQLite builds | `better-sqlite3` ABI breakage | Zero-native-compile `node:sqlite` on Node + `bun:sqlite` on Bun |
| Agent handoffs | Lost between sessions | Structured `engram_handoff_pack` + idempotent retries (`idempotency_key`) |
| Audit trail | Overwritten and lost | Per-namespace SHA-256 event chain, metadata digest and versioned `node_history` |

## Upgrading

Check the [changelog](CHANGELOG.md) for the changes included in each build. Stop all MCP servers and hook writers before switching versions. Take a backup with the installed version and keep an offline copy of both SQLite databases.

### From 2.x to 3.x

Since 3.0, Engram defaults to `~/.engram` regardless of the working directory. It no longer discovers `./data/engram.db`. If that is where your memory lives, set `ENGRAM_DATA_DIR` to the **absolute path of that data directory** before launching the CLI or server. Use the same directory when configuring clients with `engram onboard`. Check the directory and node counts in `engram status` before writing new memories.

### 3.1.0

- Use Bun 1.4.2+ or Node.js 24.17.0+ with SQLite FTS5.
- Run `engram onboard` once after upgrading. It removes legacy per-turn `Stop` autosave hooks and installs `SessionEnd` hooks for Claude, Codex and Gemini.
- `tokens.yaml` must contain at least one credential, use only known keys, and have mode `0600`. Dynamic registration cannot be combined with automatic OAuth approval.
- `mutate_state` now supports `{ op: "unarchive", node_id }`. Fuzzy matches are review-only and never merge automatically.
- The old `engram tui` alias and `getHookTemplates().stopAutosave` surface were removed. Use `engram usage` and `sessionEndAutosave`.

### 3.2.0

1. Upgrade all writers together. The first normal open (for example, `engram status`) checks existing event content and records an integrity baseline in `event_heads`. An older writer cannot maintain this baseline.
2. Run `engram doctor` to check both databases and the event chain. A diagnostic run before initialization only verifies the existing content chain. Metadata changes and deleted tail records from before the baseline cannot be detected retrospectively. The digest resides in the same database and cannot prove integrity against replacement of the entire database.
3. Re-run `engram onboard` to refresh managed hooks with the chosen data directory, namespace and agent ID. Check `engram maintenance --dry-run` before enabling regular maintenance.
4. To roll back, stop every writer, run `engram backups` and restore the supported pre-upgrade snapshot with `engram restore <id>`. The new recovery commands work even when the live schema is newer than the running binary. Normal access and restoration of an unsupported snapshot remain blocked.

### 3.3.0

The `local` provider now runs a real multilingual model. Existing configurations that specify `none` stay off on upgrade. To enable local search in an existing data directory, stop its writers, back up both databases and run:

```bash
engram onboard --local
engram doctor
engram status
```

This command updates the selected directory's `engram.env` and indexes active memories across its namespaces in batches. It preserves unrelated file settings and leaves MCP registrations alone. If an older client registration sets `ENGRAM_EMBEDDING_PROVIDER` or a custom model command, remove that per-client override to use the shared provider. Reconnect MCP clients after changing models. Fresh registrations store only the data directory, namespace and agent ID.

The built-in model can take over an empty vector index. Engram refuses to mix populated indexes from external models or the old test hash provider, even at a matching width. To switch, back up the directory, stop writers, set a fresh `ENGRAM_VEC_DB_FILENAME` in `engram.env` and run `engram onboard --local`. Keep the original index and configuration together for rollback.

## Quick Start

### Install (recommended)

Requires **Bun `>= 1.4.2`** (recommended) or **Node.js `>= 24.17.0`** (built-in `node:sqlite`).

```bash
bun install -g @kooroot/engram     # or: npm i -g @kooroot/engram
engram onboard                      # interactive wizard: data dir, namespace, embedding, MCP & hooks
engram doctor                       # verify runtime, SQLite integrity, embeddings, MCP registrations
engram doctor --remote              # also verify Remote MCP, tokens.yaml, OAuth 2.1, and /mcp gate
```

`engram onboard` detects installed AI CLIs (`claude`, `codex`, `gemini`), registers Engram as a stdio MCP server, and optionally installs lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `SessionEnd` autosave).

The SQLite build must support FTS5. Run `engram doctor` to check the runtime and database features.

### Offline semantic search

Accept **Built-in multilingual search** in a fresh `engram onboard` setup. The npm package includes [Blink multilingual int8](https://huggingface.co/minishlab/blink-multilingual-64M-int8) and its vocabulary in a read-only SQLite file. The package download is about 49 MB and the model occupies about 75 MB on disk. Only the required token rows are read during inference. Local embedding works without a separate installation, service, GPU, API key or runtime model download. The [model notice](models/NOTICE.md) identifies the source and license.

The wizard indexes existing active nodes, and subsequent writes update their embeddings. Try `engram context "recover a forgotten password" --strategy semantic` with a memory about password resets. `search_memory` defaults to cosine similarity 0.3 locally and 0.5 with other providers. In a recognized project directory the automatic prompt hook limits search to the project and its directly linked memories. Explicit MCP searches still use the selected namespace and authorized scopes.

Choose `none` for graph and keyword search alone. The library and CLI keep this setting by default until configured. Local embedding keeps memory text on the machine. Session autosave has its own provider and settings.

Engram uses `~/.engram` from every working directory. To use a project-local database, set `ENGRAM_DATA_DIR` to its absolute directory before starting the CLI or MCP server. Existing files are never moved automatically.

Library users should register tools with `registerEngramTools(server, context)`. The positional `registerAllTools` entry point has been removed. Use `stateTree.getNodeByName(name, type)` for typed lookups. Use `idempotencyStore.run` with a synchronous SQLite callback returning a non-null JSON result. Standalone replay-record writes are no longer exposed. An outstanding key recorded with an earlier request hash can return a conflict after upgrading. Verify the original operation before issuing a new key.

### From source (development)

```bash
git clone https://github.com/kooroot/Engram.git
cd Engram
bun install --frozen-lockfile
bun run build
bun link
engram onboard
```

The first source build fetches pinned model files and checks their SHA-256 digests. For an offline source build, place the upstream `model.safetensors` and `tokenizer.json` files from the [pinned revision](models/NOTICE.md) in one folder and run `node scripts/prepare-local-model.mjs /path/to/folder` before building. Published packages already include the prepared index.

### One memory, every AI CLI

| Tool | Manual stdio MCP registration |
|------|-------------------------------|
| **Claude Code** | `claude mcp add engram --scope user --env ENGRAM_DATA_DIR=$HOME/.engram -- engram mcp` |
| **Codex CLI** | `codex mcp add engram --env ENGRAM_DATA_DIR=$HOME/.engram -- engram mcp` |
| **Gemini CLI** | `gemini mcp add -s user -e ENGRAM_DATA_DIR=$HOME/.engram engram engram mcp` |
| **Claude Desktop** | Point `mcpServers.engram` to `command: "engram"`, `args: ["mcp"]` |
| **Cloud MCP Clients** | Connect over HTTPS to `/mcp` with OAuth 2.1 or `tokens.yaml` Bearer auth ([docs/REMOTE_MCP.md](docs/REMOTE_MCP.md)) |

## Interfaces

Engram exposes the same knowledge graph through four interfaces:

| Mode | Who uses it | How |
|------|-------------|-----|
| **Local MCP (stdio)** | Claude Code, Codex, Gemini, Cursor | `engram mcp` (or auto-detected piped stdin) |
| **Remote MCP (HTTP)** | Cloud connectors & multi-agent hubs | `POST/GET/DELETE /mcp` via `engram serve` |
| **CLI + TUI** | Humans & scripts | `engram status`, `engram search`, `engram usage`, `engram backup/restore` |
| **REST API & Library** | Dashboards, orchestrators, Effect v4 apps | `/api/*` + package subpath exports (`.`, `./effect`, `./policy`, `./auth`, `./api`, `./mcp`, `./db`) |

### MCP Tools (10)

| Tool | Purpose |
|------|---------|
| `engram_context_brief` | One-shot session brief: pinned global rules + latest task handoff + active project decisions |
| `engram_handoff_pack` | Read/write structured cross-agent task handoff packets (`artifacts`, `open_issues`, `to_role`) |
| `engram_pin_rule` | Pin a durable `rule` invariant (immune to confidence decay & archival, ranked first in context) |
| `get_context` | Primary read path — multi-scope graph + semantic hybrid, token-budgeted |
| `mutate_state` | Create / update / delete / unarchive nodes (atomic `BEGIN IMMEDIATE`, idempotent, attributed) |
| `link_entities` | Create / update / delete SPO edges (auto-upsert on triplet) |
| `query_engram` | Lookup by id/name/type, or batched BFS graph traversal (depth ≤ 5) |
| `search_memory` | Namespace-scoped semantic vector search (`sqlite-vec`) |
| `log_event` | Append to immutable SHA-256 hash-chained event log |
| `merge_nodes` | Unify same-type active duplicates (re-points edges, archives source, cleans vectors) |

**Selecting memory.** A credential's scopes limit what it can read. Without an explicit selection, reads use the caller's namespace, including `X-Engram-Namespace` on HTTP MCP. A wildcard credential still reads one namespace by default. For a combined view, pass `read_scopes: ["global", "project:hub"]` or `["project:*"]` to tools that support it. Writes target one namespace. Use the returned node's namespace when updating it.

In the shared `default` namespace, pass a project node ID or name to `engram_context_brief` to focus on that project's linked memories. Use an ID when names overlap. A qualified project such as `project:hub` requests the project namespace and authorized global context. An explicit `read_scopes` list overrides the inferred selection.

### CLI Highlights

```bash
engram status                              # namespace stats + semantic status
engram usage                               # interactive TUI dashboard (--plain for static output)
engram nodes --type decision               # list nodes filtered by type
engram node "Alice"                        # full detail (props, edges, version, attribution)
engram search "sqlite-vec"                 # FTS5-backed keyword search
engram context "Engram roadmap" --strategy hybrid --max-tokens 2000
engram maintenance --dry-run               # accurate preview of decay / archive / orphan counts
engram maintenance --dedup --compact-history

# Backups & restore (VACUUM INTO snapshots + live-process guard)
engram backup --label before-upgrade --keep 5
engram backups
engram restore --latest

# JSON transfer rebuilds FTS5 and chains imported events into the target journal
engram --namespace project:hub export > hub.json
engram import hub.json --target project:hub --strategy merge
engram --namespace project:hub reembed     # optional, vectors are separate from the JSON bundle

# Remote Streamable HTTP MCP + OAuth 2.1 + REST server
engram serve --port 3333 --host 127.0.0.1
```

The CLI streams one JSON document on export. Import validates the rows in a private temporary SQLite database before it opens the destination. Allow temporary disk space for a copy of the bundle and its indexes. Malformed input cannot partially populate the destination. The library's `exportNamespace()` returns an in-memory object. REST import has a separate byte limit.

### REST API

All namespace-scoped routes honor `?namespace=xyz` or `X-Engram-Namespace` and enforce `PolicyHook` read/write scopes (`403 SCOPE_DENIED` on violation):

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/api/health` | Public liveness probe (`version`, `mcp`, `auth`) |
| `GET` | `/api/metrics` | Prometheus text metrics (requires wildcard read scope when auth is enabled) |
| `ALL` | `/mcp` | Remote Streamable HTTP MCP (stateful sessions + stateless fallback) |
| `GET` | `/api/status`, `/api/namespaces`, `/api/usage` | Scoped stats, visible namespaces, per-agent token usage |
| `GET` | `/api/nodes`, `/api/nodes/:id`, `/api/edges/:nodeId`, `/api/search`, `/api/events`, `/api/history/:nodeId` | Scoped read/query endpoints |
| `POST` | `/api/context`, `/api/brief` | Multi-scope context & one-shot brief |
| `POST` | `/api/mutate`, `/api/link`, `/api/log`, `/api/pin-rule`, `/api/merge` | Write endpoints (Zod-validated, idempotency-keyed) |
| `POST` / `GET` | `/api/handoff`, `/api/handoff/:taskId` | Cross-agent handoffs (supports `project:*` prefix wildcards) |
| `GET` / `POST` | `/api/export`, `/api/import` | Scoped JSON bundle export & import |

## Remote MCP & OAuth 2.1

See [docs/REMOTE_MCP.md](docs/REMOTE_MCP.md) for full setup with Cloudflare Tunnel, Tailscale Funnel, `~/.engram/tokens.yaml`, and OAuth 2.1 endpoints:

- `GET /.well-known/oauth-protected-resource` (RFC 9728)
- `GET /.well-known/oauth-authorization-server` (RFC 8414)
- `GET/POST /authorize` (PKCE `S256` mandatory; **Fail-Closed `503`** without `ENGRAM_OAUTH_APPROVAL_SECRET` on public URLs, non-loopback binds, or DCR servers)
- `POST /token` (`authorization_code`, single-use rotating `refresh_token` with family reuse revocation, `client_credentials`)
- `POST /revoke` (RFC 7009 token/family revocation)
- `POST /register` (RFC 7591 Dynamic Client Registration — opt-in, operator approval required, strict `https://`/loopback URI validation, short TTL for unapproved clients)

## Write and query behavior

- Supply `expected_version` with an update, delete or unarchive to detect concurrent changes. A stale version returns `VERSION_CONFLICT` (HTTP 409) and rolls back the batch. Read the current node before retrying.
- Maintenance keeps projects, decisions, rules, preferences and nodes with a live relationship to another active node. Reads leave timestamps unchanged. Unlinked memories can still be archived, including eligible orphans after 30 days by default.
- A keyed write and its replay record commit together in the main SQLite database. A retry with the same namespace, key, tool, caller attribution and payload replays the recorded response. A conflicting payload or tool is rejected. Keys expire after seven days. Embedding work starts after commit.
- For `query_engram`, use `node_name` with `node_type` to distinguish entities with the same name. Lookup and exact deduplication both trim, lowercase and apply Unicode NFKC normalization.
- `max_tokens` bounds the estimated size of the tool text (3.3 characters per token). JSON responses prioritize nodes, then edges. Oversized nodes may appear as references with `id`, `type`, `name` and `namespace`. Check `meta.truncated` and fetch by ID with a larger budget for more detail.

## Architecture

```
Local Agents (stdio) ──▶ MCP Server (10 tools + pluggable ToolModule[])
Cloud Agents (HTTPS) ──▶ Hono Edge (/mcp + OAuth 2.1 + REST /api/*)
                             │  CallerContext (tokens.yaml / OAuth / AsyncLocalStorage)
                             ▼
                        PolicyHook (Effect v4 Context.Service — ScopeOnlyPolicyLive)
                             │
                             ▼
                        EngramService (Multi-Scope + Brief + Handoffs + Idempotency)
                             │
                             ▼
                        DbAdapter (node:sqlite on Node / bun:sqlite on Bun)
                        ├── engram.db      (events, nodes, edges, node_history, nodes_fts,
                        │                   task_handoffs, idempotency_keys, usage_log,
                        │                   oauth_tokens, oauth_dynamic_clients)
                        └── engram-vec.db  (embeddings + sqlite-vec vec_embeddings)
```

## Configuration

Both the CLI and library read `<dataDir>/engram.env`. Explicit options take precedence over the process environment, then the selected file, then defaults. `loadConfig()` and `createApp()` keep file values local to the instance. For process-wide loading, import `autoLoadEngramEnv(dataDir?)` or `loadEnvFile(filePath)` from `@kooroot/engram`. Set `ENGRAM_NO_ENV_FILE=1` in the environment to disable automatic loading.

| Variable | Default | Description |
|----------|---------|-------------|
| `ENGRAM_DATA_DIR` | `~/.engram` | SQLite data directory. Newly created directories use `0700` on POSIX |
| `ENGRAM_NAMESPACE` | `default` | Default namespace (`default`, `global`, `project:foo`, `team:bar`) |
| `ENGRAM_NAMESPACE_ALLOWLIST` | *(unset)* | Exact additional HTTP namespaces. When set, REST and MCP grants are limited to these names and the server default. Wildcard read requests must be replaced with an explicit list |
| `ENGRAM_EMBEDDING_PROVIDER` | `none` | `local` (bundled, fixed 256 dimensions, preselected in new setups), `openai`, `ollama` (default 768 dimensions), `shell` or `none` |
| `ENGRAM_VEC_DB_FILENAME` | `engram-vec.db` | Vector index filename in the data directory. Use a separate index when switching models. |
| `ENGRAM_TOKENS_FILE` | `<dataDir>/tokens.yaml` or `~/.engram/tokens.yaml` | Per-agent Bearer tokens & OAuth clients (fails closed on parse error) |
| `ENGRAM_API_TOKEN` | — | Wildcard Bearer token(s), comma-separated |
| `ENGRAM_PUBLIC_URL` | — | Public HTTPS origin for OAuth 2.1 metadata & Host allowlist |
| `ENGRAM_OAUTH_APPROVAL_SECRET` | — | Operator secret required on interactive `/authorize` |
| `ENGRAM_OAUTH_DYNAMIC_REGISTRATION` | `0` | Set `1` to enable RFC 7591 `POST /register` |
| `ENGRAM_CORS_ORIGIN` | *(none)* | Explicit comma-separated allowed browser origins (never `*` by default) |
| `ENGRAM_ALLOWED_HOSTS` | *(loopback + publicUrl)* | Additional allowed `Host` values, e.g. `192.168.1.5:3333` or `[::1]:3333` |
| `ENGRAM_TRUST_PROXY` | `0` | Set `1` to honor `X-Forwarded-For` / `X-Forwarded-Host` behind a trusted proxy |
| `ENGRAM_ALLOW_UNAUTHENTICATED` | `0` | Explicit opt-in required to bind a non-loopback host (`0.0.0.0`) without auth |
| `ENGRAM_RATE_BURST` / `ENGRAM_RATE_PER_SEC` | `60` / `10` | Per-client token-bucket rate limit (`ENGRAM_RATE_LIMIT=off` to disable) |
| `ENGRAM_BACKUP_KEEP` | `5` | Number of managed snapshots to retain, a positive integer |
| `ENGRAM_IMPORT_MAX_BYTES` | `16777216` | REST import request limit in bytes. Use the CLI for larger JSON files |

## Security Model

- **Fail-Closed by Default:** Malformed, empty, or loosely permissioned `tokens.yaml`, empty `ENGRAM_API_TOKEN`, non-loopback binds without auth, unauthorized scopes, and unprotected `/authorize` endpoints refuse to operate.
- **Per-Agent Scope Isolation:** Every MCP tool and REST read/write/export/import endpoint enforces `PolicyHook` against the caller's `readScopes` / `writeScopes` (re-derived live from config on OAuth lookups).
- **Browser & Network Hardening:** No wildcard CORS by default; cross-origin `Origin` headers and unexpected `Host` headers (DNS rebinding) return `403`; per-endpoint `bodyLimit` and Zod bounds prevent payload DoS; per-agent MCP session caps prevent cross-agent session eviction.
- **Persistent OAuth 2.1 Hardening:** Tokens are stored only as SHA-256 hex digests; refresh token replay immediately revokes the entire token family; absolute session lifetime (90d) bounds rotation chains.
- **Local privacy.** Engram preserves existing directory permissions and restricts its own database, backup and `engram.env` files on POSIX. Use separate regular files for the two databases. Linked database files are refused. Choose a private data directory and run `chmod 600` on the selected `tokens.yaml` before use. Embeddings and session autosave use separate providers. Review the autosave configuration before sending transcripts to a model.

## Development

```bash
bun install --frozen-lockfile # Install locked dependencies
bun run typecheck           # Strict tsc across src/, tests/ and scripts/
bun run build               # Prepare/verify the local model, compile dist/ and copy SQL
bun run test                # Run all tests on Bun (bun:sqlite)
bun run test:node           # Run all tests on Node.js (node:sqlite via Vitest)
bun run bench               # Run scripts/bench-perf.ts hot-path benchmarks
```

The FTS and performance benchmarks use disposable databases. `bun run bench --scale=1000 --live=/path/to/snapshot` runs the write benchmarks on a copy. The two fixture population scripts require an explicit `ENGRAM_DATA_DIR` pointing to a test directory.

## License

MIT
