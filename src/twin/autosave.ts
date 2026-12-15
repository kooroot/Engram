import { normalizeName } from '../engine/dedup.js';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import type { EngramCore } from '../service.js';
import type { CreateLinkOp } from '../types/operations.js';
import { extractWithProvider, type ProviderName } from './providers.js';
import type { Extraction, ExtractionItemT } from './schema.js';

export interface AutosaveReport {
  created: number;
  updated: number;
  skipped: number;
  /** Reason for skipping (only set when skipped > 0). */
  skipReason?: 'too_small';
  /** True when only the bounded tail of a large transcript was extracted. */
  truncated?: boolean;
  linksCreated: number;
  /** Items dropped because an earlier item in the same batch had the same name. */
  duplicatesInBatch: number;
  errors: string[];
}

/**
 * SessionEnd hooks use a transcript stamp to skip repeated delivery of an
 * unchanged transcript. Exact-name creates are serialized by BEGIN IMMEDIATE,
 * so concurrent autosave processes converge on one node.
 */

export interface RunAutosaveOpts {
  core: EngramCore;
  transcriptPath: string;
  provider: ProviderName;
  apiKey?: string;
  model?: string;
  /** Inject a custom extraction fn (for tests). */
  extractFn?: (transcript: string) => Promise<Extraction>;
  /** Skip if transcript file is smaller than this (default 200 bytes). */
  minTranscriptBytes?: number;
  /**
   * Read at most this many trailing bytes (default 200_000 ≈ 50k tokens).
   */
  maxTranscriptBytes?: number;
}

const KIND_TO_NODE_TYPE: Record<ExtractionItemT['kind'], string> = {
  decision: 'decision',
  preference: 'preference',
  fact: 'fact',
  insight: 'insight',
  person: 'person',
  project_update: 'project',
};

export async function runAutosave(opts: RunAutosaveOpts): Promise<AutosaveReport> {
  const report: AutosaveReport = {
    created: 0, updated: 0, skipped: 0, linksCreated: 0,
    duplicatesInBatch: 0, errors: [],
  };

  const stat = statSync(opts.transcriptPath);
  const minBytes = opts.minTranscriptBytes ?? 200;
  const maxBytes = opts.maxTranscriptBytes ?? 200_000;
  if (stat.size < minBytes) {
    report.skipped = 1;
    report.skipReason = 'too_small';
    return report;
  }
  const bytesToRead = Math.min(stat.size, maxBytes);
  const buffer = Buffer.allocUnsafe(bytesToRead);
  const fd = openSync(opts.transcriptPath, 'r');
  try {
    readSync(fd, buffer, 0, bytesToRead, stat.size - bytesToRead);
  } finally {
    closeSync(fd);
  }
  let transcript = buffer.toString('utf8');
  if (stat.size > maxBytes) {
    report.truncated = true;
    const firstCompleteLine = transcript.indexOf('\n');
    if (firstCompleteLine >= 0) transcript = transcript.slice(firstCompleteLine + 1);
  }
  const extraction = opts.extractFn
    ? await opts.extractFn(transcript)
    : await extractWithProvider({
        provider: opts.provider,
        transcript,
        ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
        ...(opts.model !== undefined ? { model: opts.model } : {}),
      });

  if (extraction.items.length === 0) return report;

  // Dedup within the same extraction batch: keep the highest-confidence item
  // per name. The LLM occasionally emits the same fact twice (e.g. as both a
  // 'decision' and 'preference'); without this, the second pass would silently
  // update the node the first pass just created and the report would lie.
  const seenNames = new Set<string>();
  const deduped: ExtractionItemT[] = [];
  for (const sorted of [...extraction.items].sort(
    (a, b) => b.confidence - a.confidence,
  )) {
    const key = normalizeName(sorted.name);
    if (seenNames.has(key)) {
      report.duplicatesInBatch += 1;
      continue;
    }
    seenNames.add(key);
    deduped.push(sorted);
  }

  for (const item of deduped) {
    try {
      const nodeType = KIND_TO_NODE_TYPE[item.kind];
      const existing = opts.core.stateTree.getNodeByName(item.name, nodeType);

      let nodeId: string;
      if (existing) {
        // `set` shallow-merges into existing properties (newer extraction
        // wins on key collision). See state-tree.ts:257 for the merge impl.
        opts.core.stateTree.mutate([{
          op: 'update',
          node_id: existing.id,
          set: item.properties ?? {},
          summary: item.summary,
          confidence: item.confidence,
        }]);
        nodeId = existing.id;
        report.updated += 1;
      } else {
        const { results } = opts.core.stateTree.mutate([{
          op: 'create',
          type: nodeType,
          name: item.name,
          summary: item.summary,
          properties: item.properties ?? {},
          confidence: item.confidence,
        }]);
        nodeId = results[0]!.node_id;
        report.created += 1;
      }

      // Resolve link targets by name; silently skip missing (autosave runs after
      // session, target may legitimately not exist yet)
      const linkOps: CreateLinkOp[] = [];
      for (const link of item.links) {
        const target = opts.core.stateTree.getNodeByName(link.target_name);
        if (!target) continue;
        linkOps.push({
          op: 'create',
          source_id: nodeId,
          predicate: link.predicate,
          target_id: target.id,
          confidence: item.confidence,
        });
      }
      if (linkOps.length > 0) {
        opts.core.stateTree.link(linkOps);
        report.linksCreated += linkOps.length;
      }
    } catch (err) {
      report.errors.push(`${item.name}: ${(err as Error).message}`);
    }
  }

  return report;
}
