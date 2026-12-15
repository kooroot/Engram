import { loadConfig } from '../config/index.js';
import { Command, Option } from 'commander';
import { execFileSync } from 'node:child_process';
import { createEngramCore, type EngramCore } from '../service.js';
import * as svc from '../service.js';
import * as fmt from './formatters.js';
import type { EventType } from '../types/index.js';
import type { Period, Breakdown } from './usage.js';

// Interactive/rare commands (onboard, doctor, usage TUI, reset, backup,
// restore) are imported INSIDE their action handlers. The CLI binary is
// spawned by Claude Code hooks on every SessionStart / UserPromptSubmit, and
// eagerly importing the TUI stack dominated that cold start — `ink` alone
// costs ~183ms to import (vs ~4ms for commander, ~3ms for node:sqlite).
// Lazy-loading it cut `engram context` hook latency from ~250ms to ~70ms.

// Hook event names accepted by `engram context --hook-format`. Limited to
// what Claude Code's hook contract actually consumes; reject typos at the CLI
// boundary so we don't silently emit unparseable JSON to the hook host.
const HOOK_EVENTS = new Set(['SessionStart', 'UserPromptSubmit']);

/** M2: Safe parseInt with fallback for CLI options */
function safeInt(val: string | undefined, fallback: number): number {
  if (!val) return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Check if a CLI binary is available on PATH. Used by autosave auto-detect. */
function hasCli(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: ['ignore', 'pipe', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

function withCore(
  fn: (core: EngramCore) => void | Promise<void>,
  namespace?: string,
) {
  return async () => {
    const core = createEngramCore(namespace ? { namespace } : {});
    try {
      await fn(core);
    } finally {
      await core.closeAsync();
    }
  };
}

export function registerCLICommands(program: Command): void {
  // Global --namespace flag overrides ENGRAM_NAMESPACE env var
  program.option('-n, --namespace <name>', 'Namespace to operate on (default: from ENGRAM_NAMESPACE or "default")');

  const ns = () => (program.opts() as { namespace?: string }).namespace;

  const fileConfig = () => loadConfig({ namespace: ns() });

  // ─── onboard ─────────────────────────────────────

  program
    .command('onboard')
    .description('Configure the data directory, semantic search, MCP clients and hooks')
    .option('--local', 'Enable bundled offline search and index existing memories without changing client registrations')
    .action(async (opts) => {
      const { runOnboard, enableLocalSearch } = await import('./onboard.js');
      if (opts.local) {
        const { dataDir, namespace } = fileConfig();
        const count = await enableLocalSearch(dataDir, namespace);
        console.log(`Local search enabled in ${dataDir}. Indexed ${count} memories. Restart existing MCP clients.`);
        return;
      }
      await runOnboard();
    });

  // ─── backup / backups / restore ─────────────────

  program
    .command('backup')
    .description('Create a snapshot of the engram DB (auto-prunes oldest beyond --keep)')
    .option('-l, --label <label>', 'Human-readable label appended to the backup folder name')
    .option('-k, --keep <n>', 'Keep newest N backups (default 5; or set ENGRAM_BACKUP_KEEP env var)')
    .action(async (opts: { label?: string; keep?: string }) => {
      const { createBackup, parseKeep } = await import('./backup.js');
      const keep = opts.keep === undefined ? undefined : parseKeep(opts.keep);
      createBackup({ config: fileConfig() }, { label: opts.label, keep });
    });

  program
    .command('backups')
    .description('List all backups for the current data directory')
    .action(async () => {
      const { runListBackups } = await import('./backup.js');
      runListBackups({ config: fileConfig() });
    });

  program
    .command('restore [id]')
    .description('Restore a backup (interactive picker if no id given). Creates a safety backup of current state by default.')
    .option('--latest', 'Restore the most recent backup (no picker)', false)
    .option('-y, --yes', 'Skip confirmation prompt', false)
    .option('--no-safety-backup', "Don't create a safety backup of current state before restoring (DANGEROUS)")
    .option('--force', 'Override live-process open-connection guard (DANGEROUS)', false)
    .action(async (id: string | undefined, opts: { latest?: boolean; yes?: boolean; safetyBackup?: boolean; force?: boolean }) => {
      const { runRestore } = await import('./restore.js');
      // commander turns --no-safety-backup into safetyBackup=false (default true)
      const noSafety = opts.safetyBackup === false;
      await runRestore({ config: fileConfig() }, { id, latest: opts.latest, yes: opts.yes, noSafetyBackup: noSafety, force: Boolean(opts.force) });
    });

  // ─── reset ───────────────────────────────────────

  program
    .command('reset')
    .description('Delete all data for a namespace (asks whether to backup first; safe by default)')
    .option('-a, --all', 'Reset every namespace in the DB, not just the current one', false)
    .option('-y, --yes', 'Skip confirm prompt. Defaults to backup ON unless --no-backup is also passed.', false)
    .option('--no-backup', "Don't create a backup before deleting (skips the backup question)")
    .action((opts: { all?: boolean; yes?: boolean; backup?: boolean }) => withCore(async (core) => {
      // commander: declaring `--no-backup` makes opts.backup default to true
      // and become false only when --no-backup is explicitly passed.
      const noBackup = opts.backup === false;
      const { runReset } = await import('./reset.js');
      await runReset(core, {
        all: opts.all,
        yes: opts.yes,
        backup: false,   // never auto-on; the runReset logic handles --yes default
        noBackup,
      });
    }, ns())());

  // ─── doctor ──────────────────────────────────────

  program
    .command('doctor')
    .description('Diagnose Engram installation (build, data dir, embeddings, MCP registration, remote MCP)')
    .option('--remote', 'Also check Remote Streamable HTTP MCP auth, tokens.yaml, OAuth 2.1, and tunnel tools')
    .option('--url <url>', 'Remote or local server base URL to probe with --remote (default: ENGRAM_PUBLIC_URL or http://127.0.0.1:3333)')
    .option('--quiet', 'Suppress the banner')
    .action(async (opts: { quiet?: boolean; remote?: boolean; url?: string }) => {
      const { runDoctor } = await import('./doctor.js');
      await runDoctor({ quiet: opts.quiet, remote: opts.remote, url: opts.url });
    });

  // ─── usage ───────────────────────────────────────
  // Default: interactive multi-tab TUI (Stats / Usage / Browse / Status).
  // --plain or non-TTY: static text output (CI-friendly).

  program
    .command('usage')
    .description('Interactive dashboard — heatmap, stats, browse, status. Pass --plain for static output.')
    .addOption(new Option('-p, --period <period>', '(--plain only) Time window').choices(['day', 'week', 'month']).default('week'))
    .addOption(new Option('-b, --by <breakdown>', '(--plain only) Breakdown').choices(['tool', 'day', 'namespace']).default('tool'))
    .option('-a, --all', '(--plain only) Include all namespaces', false)
    .option('--plain', 'Static text layout — totals + breakdown only (CI-friendly)', false)
    .action((opts: { period: string; by: string; all?: boolean; plain?: boolean }) => withCore(async (core) => {
      const useTui = !opts.plain && process.stdout.isTTY;
      if (useTui) {
        const { runTui } = await import('./tui.js');
        await runTui(core);
        return;
      }
      const { runUsage } = await import('./usage.js');
      const period = opts.period as Period;
      const breakdown = opts.by as Breakdown;
      runUsage(core, { period, breakdown, allNamespaces: !!opts.all, plain: true });
    }, ns())());

  // ─── status ──────────────────────────────────────

  program
    .command('status')
    .description('Show memory graph statistics for the current namespace')
    .action(() => withCore((core) => {
      const status = svc.getStatus(core);
      console.log(fmt.formatStatus(status));
    }, ns())());

  // ─── namespaces ──────────────────────────────────

  program
    .command('namespaces')
    .description('List all namespaces in the database')
    .action(() => withCore((core) => {
      const list = svc.listNamespaces(core);
      if (list.length === 0) {
        console.log('(no namespaces yet)');
        return;
      }
      for (const name of list) {
        const current = name === core.config.namespace ? ' (current)' : '';
        console.log(`  ${name}${current}`);
      }
    }, ns())());

  // ─── nodes ───────────────────────────────────────

  program
    .command('nodes')
    .description('List nodes in the knowledge graph')
    .option('-t, --type <type>', 'Filter by node type')
    .option('-l, --limit <n>', 'Max results', '50')
    .action((opts) => withCore((core) => {
      const nodes = svc.listNodes(core, {
        type: opts.type,
        limit: safeInt(opts.limit, 50),
      });
      console.log(fmt.formatNodeRows(nodes));
    }, ns())());

  // ─── node ────────────────────────────────────────

  program
    .command('node <name-or-id>')
    .description('Show detailed info about a node')
    .action((nameOrId) => withCore((core) => {
      const detail = svc.getNodeDetail(core, nameOrId);
      if (!detail) {
        console.error(`Node not found: ${nameOrId}`);
        process.exitCode = 1;
        return;
      }
      const resolveName = (id: string) =>
        core.stateTree.getNode(id)?.name ?? id;
      console.log(fmt.formatNodeDetail(
        detail.node, detail.outEdges, detail.inEdges, resolveName,
      ));
    }, ns())());

  // ─── edges ───────────────────────────────────────

  program
    .command('edges <name-or-id>')
    .description('Show relationships for a node')
    .action((nameOrId) => withCore((core) => {
      const result = svc.getEdgesForNode(core, nameOrId);
      if (!result) {
        console.error(`Node not found: ${nameOrId}`);
        process.exitCode = 1;
        return;
      }
      console.log(fmt.formatEdgeList(result.node.name, result.edges));
    }, ns())());

  // ─── search ──────────────────────────────────────

  program
    .command('search <query>')
    .description('Search nodes by keyword')
    .option('-l, --limit <n>', 'Max results', '20')
    .action((query, opts) => withCore((core) => {
      const results = svc.searchNodes(core, query, safeInt(opts.limit, 20));
      console.log(fmt.formatNodeRows(results));
    }, ns())());

  // ─── events ──────────────────────────────────────

  program
    .command('events')
    .description('Show recent events from the log')
    .option('-l, --limit <n>', 'Max results', '20')
    .addOption(new Option('-t, --type <type>', 'Filter by event type').choices(['observation', 'action', 'mutation', 'query', 'system']))
    .action((opts) => withCore((core) => {
      const events = svc.listEvents(core, {
        limit: safeInt(opts.limit, 20),
        type: opts.type as EventType | undefined,
      });
      console.log(fmt.formatEventRows(events));
    }, ns())());

  // ─── history ─────────────────────────────────────

  program
    .command('history <name-or-id>')
    .description('Show version history of a node')
    .action((nameOrId) => withCore((core) => {
      const result = svc.getNodeHistory(core, nameOrId);
      if (!result) {
        console.error(`Node not found: ${nameOrId}`);
        process.exitCode = 1;
        return;
      }
      console.log(fmt.formatHistory(result.node.name, result.node, result.history));
    }, ns())());

  // ─── context ─────────────────────────────────────

  program
    .command('context <topic>')
    .description('Get context for a topic (same as get_context tool)')
    .option('-e, --entities <items>', 'Comma-separated entity names', '')
    .option('-m, --max-tokens <n>', 'Token budget', '2000')
    .addOption(new Option('-s, --strategy <strategy>', 'Context strategy').choices(['graph', 'semantic', 'hybrid']).default('hybrid'))
    .addOption(new Option('--hook-format <event>', 'Wrap output as Claude Code hook JSON').choices([...HOOK_EVENTS]))
    .action((topic: string, opts: {
      entities: string;
      maxTokens: string;
      strategy: string;
      hookFormat?: string;
    }) => withCore(async (core) => {
      const entities = opts.entities
        ? opts.entities.split(',').map((s: string) => s.trim()).filter(Boolean)
        : undefined;
      const maxTokens = safeInt(opts.maxTokens, 2000);
      const context = opts.hookFormat === 'SessionStart'
        ? svc.getContextBrief(core, {
          project: core.config.namespace.startsWith('project:')
            ? core.config.namespace : core.stateTree.getProjectByCwd(process.cwd())?.id ?? topic,
          readScopes: [core.config.namespace], maxTokens,
        })
        : await svc.getContext(core, {
          topic, entities, maxTokens, strategy: opts.strategy as svc.ContextStrategy,
          promptCwd: opts.hookFormat === 'UserPromptSubmit' ? process.cwd() : undefined,
        });
      if (opts.hookFormat) {
        // Use exact-match against the service sentinel rather than substring,
        // so a legitimate context that happens to mention "No relevant context"
        // is not silently dropped.
        if (!context || context.trim() === 'No relevant context found.') {
          return; // hook injects nothing
        }
        const out = {
          hookSpecificOutput: {
            hookEventName: opts.hookFormat,
            additionalContext: `[Engram Memory] Relevant context for "${topic}":\n\n${context}`,
          },
        };
        console.log(JSON.stringify(out));
      } else {
        console.log(context);
      }
    }, ns())());

  // ─── autosave (twin mode) ───────────────────────
  program
    .command('autosave <transcript>')
    .description('Extract substance from a session transcript and save to memory (twin mode)')
    .addOption(new Option('-p, --provider <name>', 'LLM provider').choices(['auto', 'claude-cli', 'codex-cli', 'gemini-cli', 'anthropic']).default('auto'))
    .option('-m, --model <name>', 'Override default model')
    .option('--min-bytes <n>', 'Skip if transcript smaller than this', '200')
    .option('--max-bytes <n>', 'Read at most this many trailing transcript bytes', '200000')
    .action((transcript: string, opts: {
      provider: string; model?: string; minBytes: string; maxBytes: string;
    }) => withCore(async (core) => {
      let resolvedProvider: 'claude-cli' | 'codex-cli' | 'gemini-cli' | 'anthropic';
      if (opts.provider === 'auto') {
        // Priority: ENGRAM_HOST_AI hint (set by adapter scripts) →
        // first available CLI (claude > codex > gemini) → SDK fallback.
        const hostHint = process.env['ENGRAM_HOST_AI'];
        if (hostHint === 'claude' && hasCli('claude')) {
          resolvedProvider = 'claude-cli';
        } else if (hostHint === 'codex' && hasCli('codex')) {
          resolvedProvider = 'codex-cli';
        } else if (hostHint === 'gemini' && hasCli('gemini')) {
          resolvedProvider = 'gemini-cli';
        } else if (hasCli('claude')) {
          resolvedProvider = 'claude-cli';
        } else if (hasCli('codex')) {
          resolvedProvider = 'codex-cli';
        } else if (hasCli('gemini')) {
          resolvedProvider = 'gemini-cli';
        } else if (process.env['ANTHROPIC_API_KEY']) {
          resolvedProvider = 'anthropic';
        } else {
          process.stderr.write(
            '[engram] no provider available: install claude/codex/gemini CLI ' +
            'or set ANTHROPIC_API_KEY\n',
          );
          process.exitCode = 1;
          return;
        }
      } else if (
        opts.provider === 'claude-cli'
        || opts.provider === 'codex-cli'
        || opts.provider === 'gemini-cli'
        || opts.provider === 'anthropic'
      ) {
        resolvedProvider = opts.provider;
      } else {
        process.stderr.write(`[engram] unknown provider: ${opts.provider}\n`);
        process.exitCode = 1;
        return;
      }

      const { runAutosave } = await import('../twin/autosave.js');
      const { ExtractionParseError } = await import('../twin/providers.js');
      try {
        const report = await runAutosave({
          core,
          transcriptPath: transcript,
          provider: resolvedProvider,
          ...(opts.model !== undefined ? { model: opts.model } : {}),
          minTranscriptBytes: safeInt(opts.minBytes, 200),
          maxTranscriptBytes: safeInt(opts.maxBytes, 200_000),
        });

        // Summary to stderr — keeps stdout clean for hook composition
        const skipNote = report.skipReason ? ` (${report.skipReason})` : '';
        const summary =
          `[engram] autosave: ${report.created} created, ${report.updated} updated, ` +
          `${report.skipped} skipped${skipNote}, ${report.linksCreated} links` +
          (report.truncated ? ', bounded tail used' : '') +
          (report.duplicatesInBatch ? `, ${report.duplicatesInBatch} dup-in-batch` : '') +
          (report.errors.length ? `, ${report.errors.length} errors` : '');
        process.stderr.write(summary + '\n');
        if (report.errors.length) {
          for (const e of report.errors) process.stderr.write(`  error: ${e}\n`);
          // Per Codex Task 3 review note: partial-save runs must surface non-zero
          // exit so adapter hooks can distinguish full vs degraded saves.
          process.exitCode = 2;
          return;
        }
      } catch (err) {
        process.stderr.write(`[engram] autosave failed: ${(err as Error).message}\n`);
        // ExtractionParseError carries the raw LLM text — preserve it so the
        // operator can debug what the model actually emitted.
        if (err instanceof ExtractionParseError) {
          const snippet = err.rawText.slice(0, 500);
          process.stderr.write(`  raw response: ${snippet}\n`);
        }
        process.exitCode = 1;
        return;
      }
    }, ns())());

  // ─── maintenance ─────────────────────────────────

  program
    .command('maintenance')
    .description('Run maintenance cycle (decay, archive, orphan cleanup)')
    .option('-d, --dry-run', 'Preview without making changes')
    .option('--dedup', 'Merge exact normalized names and show similar names for review')
    .option('--semantic', 'With --dedup, also suggest similar nodes using stored embeddings')
    .option('--compact-history', 'Retroactively prune node version-history to keep-last-N + original v1 (bounds node_history bloat)')
    .action((opts) => withCore((core) => {
      const report = svc.runMaintenanceCycle(core, opts.dryRun ?? false, {
        dedup: opts.dedup,
        semantic: opts.semantic,
        compactHistory: opts.compactHistory,
      });
      console.log(fmt.formatMaintenanceReport(report, opts.dryRun ?? false));
    }, ns())());

  // ─── reembed ─────────────────────────────────────

  program
    .command('reembed')
    .description('Embed nodes into the vector index — backfill nodes missing a vector (e.g. after enabling embeddings), or refresh all with --force')
    .option('-f, --force', 'Re-embed every node, overwriting existing vectors (default: only nodes missing a vector)')
    .option('-a, --all-namespaces', 'Re-embed across every namespace (default: current namespace only)')
    .option('-b, --batch-size <n>', 'Nodes per embedding batch (maximum 256)', '64')
    .option('-d, --dry-run', 'Report what would be embedded without calling the provider')
    .action(async (opts) => {
      const reembedOpts = {
        force: Boolean(opts.force),
        batchSize: safeInt(opts.batchSize, 64),
        dryRun: Boolean(opts.dryRun),
      };
      const reports = [] as Awaited<ReturnType<typeof svc.reembedNamespace>>[];

      const runOne = async (namespace?: string) => {
        const core = createEngramCore(namespace ? { namespace } : ns() ? { namespace: ns()! } : {});
        try {
          reports.push(await svc.reembedNamespace(core, reembedOpts));
        } finally {
          await core.closeAsync();
        }
      };

      try {
        if (opts.allNamespaces) {
          const probe = createEngramCore(ns() ? { namespace: ns()! } : {});
          let names: string[];
          try {
            names = svc.listNamespaces(probe);
          } finally {
            await probe.closeAsync();
          }
          for (const name of names) await runOne(name);
        } else {
          await runOne();
        }
        console.log(fmt.formatReembedReport(reports, reembedOpts.dryRun));
      } catch (err) {
        console.error('Re-embed failed:', err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });

  // ─── merge ───────────────────────────────────────

  program
    .command('merge <source> <target>')
    .description('Merge source node into target (re-points edges, archives source)')
    .action((source, target) => withCore((core) => {
      try {
        const result = svc.mergeNodes(core, source, target);
        console.log(`Merged ${source} → ${target}`);
        console.log(`  edges re-pointed: ${result.merged_edges}`);
        console.log(`  edges deduplicated: ${result.dedup_edges}`);
      } catch (err) {
        console.error('Merge failed:', err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    }, ns())());

  // ─── export ──────────────────────────────────────

  program
    .command('export')
    .description('Export the current namespace as JSON (writes to stdout)')
    .option('--no-archived', 'Exclude archived nodes')
    .option('--no-events', 'Exclude event log')
    .option('--no-history', 'Exclude node history')
    .action(async (opts) => {
      const { exportToStdout } = await import('./transfer.js');
      await exportToStdout(fileConfig(), {
        includeArchived: opts.archived, includeEvents: opts.events, includeHistory: opts.history,
      });
    });

  // ─── import ──────────────────────────────────────

  program
    .command('import <file>')
    .description('Import a JSON bundle into a namespace')
    .option('--target <ns>', 'Override target namespace (default: bundle.namespace)')
    .addOption(new Option('--strategy <s>', 'Conflict strategy').choices(['skip', 'overwrite', 'merge', 'reassign']).default('skip'))
    .action(async (file, opts) => {
      const { importFile } = await import('./transfer.js');
      const result = await importFile(file, { targetNamespace: opts.target, conflictStrategy: opts.strategy });
      console.log(JSON.stringify(result, null, 2));
    });

  // ─── serve ───────────────────────────────────────

  program
    .command('serve')
    .description('Start Engram HTTP server (Remote Streamable HTTP MCP /mcp + OAuth 2.1 + REST API)')
    .option('-p, --port <port>', 'Port number', '3333')
    .option('--host <host>', 'Host to bind', '127.0.0.1')
    .option('--tokens <path>', 'Path to tokens.yaml for per-agent auth & OAuth clients')
    .option('--public-url <url>', 'Public HTTPS origin advertised in OAuth 2.1 metadata')
    .option('--allowed-hosts <hosts>', 'Comma-separated host names or exact host:port entries (bracket IPv6)')
    .option('--stateless', 'Force stateless Streamable HTTP MCP mode', false)
    .option('--allow-unauthenticated', 'Allow binding a non-loopback host without auth (DANGEROUS)', false)
    .action(async (opts) => {
      const { createApp } = await import('../api/index.js');
      const core = createEngramCore(ns() ? { namespace: ns()! } : {});
      let app: ReturnType<typeof createApp>;
      try {
        app = createApp(core, {
          tokensFile: opts.tokens,
          publicUrl: opts.publicUrl,
          allowedHosts: typeof opts.allowedHosts === 'string'
            ? opts.allowedHosts.split(',').map((host: string) => host.trim()).filter(Boolean)
            : undefined,
          mcpStateless: Boolean(opts.stateless),
          bindHost: opts.host,
          allowUnauthenticated: Boolean(opts.allowUnauthenticated),
        });
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        await core.closeAsync();
        process.exitCode = 1;
        return;
      }
      const port = parseInt(opts.port, 10);

      const logBanner = (boundPort: number) => {
        const displayHost = opts.host.includes(':') ? `[${opts.host}]` : opts.host;
        console.log(`Engram server listening on http://${displayHost}:${boundPort}`);
        console.log(`  namespace (default): ${core.config.namespace}`);
        console.log(`  MCP  POST/GET/DELETE /mcp  (Streamable HTTP)`);
        console.log(`  Auth GET  /.well-known/oauth-authorization-server`);
        console.log(`  REST GET  /api/health, /api/status, /api/usage, /api/nodes, /api/search, /api/events`);
        console.log(`  REST POST /api/context, /api/brief, /api/mutate, /api/link, /api/log, /api/handoff, /api/pin-rule`);
        console.log('  Select memory with X-Engram-Namespace (REST also accepts ?namespace=xyz)');
        if (opts.host === '0.0.0.0' || opts.host === '::') {
          const extra = opts.allowedHosts ?? process.env.ENGRAM_ALLOWED_HOSTS;
          const publicUrl = opts.publicUrl ?? process.env.ENGRAM_PUBLIC_URL;
          const hosts = ['loopback', extra, publicUrl && new URL(publicUrl).host].filter(Boolean);
          console.log(`  allowed hosts: ${hosts.join(', ')}`);
        }
      };

      const bunGlobal = (globalThis as {
        Bun?: { serve: (o: { fetch: typeof app.fetch; port: number; hostname: string }) => { port: number; stop: () => void } };
      }).Bun;

      if (bunGlobal?.serve) {
        const server = bunGlobal.serve({ fetch: app.fetch, port, hostname: opts.host });
        logBanner(server.port);
        const shutdown = async () => {
          server.stop();
          await core.closeAsync();
          process.exit(0);
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
      } else {
        const { serve } = await import('@hono/node-server');
        const server = serve({ fetch: app.fetch, port, hostname: opts.host }, info => logBanner(info.port));
        const shutdown = async () => {
          server.close();
          await core.closeAsync();
          process.exit(0);
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
      }
    });
}
