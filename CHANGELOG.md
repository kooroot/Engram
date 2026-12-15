# Changelog

## [3.3.0] - 2026-12-15

### Added

- The npm package includes Blink multilingual int8 for offline semantic search. It reads token vectors from a packaged SQLite file and adds no runtime dependencies. The `local` provider replaces the old deterministic test hash.
- Fresh onboarding preselects local search. `engram onboard --local` enables it for the chosen data directory and indexes existing memories. Unconfigured usage and explicit `none` remain graph-only.
- The prompt hook uses the current directory's project when available. It searches only that project's active links and recognizes the project name inside natural-language prompts.

### Changed

- MCP registrations use the shared file for model settings. Existing client environment overrides still take precedence. Remove stale per-client provider overrides and reconnect when upgrading.
- Empty vector indexes can switch to the bundled model. Populated external or unknown indexes are protected from mixing with Blink. Back up first and select a fresh vector filename to switch models.
- Backfill and import process embeddings in bounded batches. They refresh stale vectors, discard late responses after edits or deletion, and invalidate cached contexts when vectors change.

## [3.2.0] - 2026-12-15

### Upgrade

- Stop all writers and save a pre-upgrade backup. Upgrade the CLI, MCP servers and hooks together. On first normal open Engram verifies existing event content and establishes a per-namespace digest over all event fields. Older binaries cannot update this digest. Run `engram status`, `engram doctor` and `engram onboard` before restarting clients.
- Keep an offline copy. The in-database baseline detects subsequent metadata changes and journal truncation. It cannot establish the history of earlier metadata or protect against replacement of the entire database.

### Fixed

- Read from the selected namespace by default, including wildcard credentials over HTTP MCP. Require an explicit selection for cross-namespace reads. Apply the namespace allowlist to both transports, match prefixes case-sensitively and invalidate cached wildcard reads on writes.
- Check main and vector migrations separately in `doctor`. Check journal integrity and reject loose `tokens.yaml` permissions consistently with the server.
- Read `engram.env` per library instance, export the process-level loaders, preserve credentials during onboarding and restrict the environment file's permissions. Preserve user-managed directory permissions.
- Install hooks with the MCP client's data directory and namespace. Preserve other commands in shared groups and unrelated scripts with matching names.
- Accept exported empty node names and journals larger than 100,000 events. Stream CLI exports, stage imports in private temporary SQLite storage, validate individual records and preserve duplicate event occurrences. REST requests retain a byte limit.
- Keep maintenance from decaying or archiving projects, decisions and nodes linked to active peers. Keep semantic search read-only and report vector dimension errors separately. Purge stale vectors during maintenance.
- Allow snapshot creation, listing, read-only export of readable data and restoration of supported backups when the live schema is newer. Validate backup retention before creating or pruning snapshots.
- Use matched routes for metric labels, report overflow and honor port-qualified host rules. Skip incomplete oversized JSONL records during autosave. Claim each transcript revision once and expire the markers after one hour.

### Added

- Project briefs resolve project IDs and names in the shared graph and reserve space for linked decisions. Session-start hooks use the working directory to distinguish projects.
- Optional `expected_version` for updates, deletes and unarchives prevents stale writes. Version conflicts roll back the entire batch.
- Regression coverage for HTTP MCP, REST route authorization, installed hooks, CLI diagnostics and rollback, large transfers, journal integrity and required sqlite-vec behavior on Bun and Node.

## [3.1.0] - 2026-12-15

- Moved autosave to session end, limited automatic deduplication to exact matches and added unarchive.
- Added cross-process cache invalidation, atomic vector replacement, active graph exports and stricter credential checks.

## [3.0.0] - 2026-12-15

- Standardized the default data directory on `~/.engram`. Set `ENGRAM_DATA_DIR` explicitly for a 2.x database in `./data/engram.db`.
- Updated remote MCP, scoped authorization, OAuth and multi-agent memory support.
