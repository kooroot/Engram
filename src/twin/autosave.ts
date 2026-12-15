import { normalizeName } from '../engine/dedup.js';
import { closeSync, openSync, readSync, fstatSync } from 'node:fs';
import type { EngramCore } from '../service.js';
import type { CreateLinkOp } from '../types/operations.js';
import { extractWithProvider, type ProviderName } from './providers.js';
import type { Extraction, ExtractionItemT } from './schema.js';

export interface AutosaveReport {
  created: number;
  updated: number;
  skipped: number;
  /** Reason for skipping (only set when skipped > 0). */
  skipReason?: 'too_small' | 'no_complete_records';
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

/** Read a bounded window plus one byte to distinguish a record boundary from a partial line. */
function readTranscript(file: string, min: number, max: number): { text: string; truncated: boolean; tooSmall: boolean } {
  if (!Number.isSafeInteger(max) || max < 1) throw new Error('maxTranscriptBytes must be a positive integer');
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    if (size < min) return { text: '', truncated: false, tooSmall: true };
    const truncated = size > max;
    const start = truncated ? size - max - 1 : 0;
    const bytes = Buffer.alloc(size - start);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, start + read);
      if (!n) break;
      read += n;
    }
    let offset = truncated ? 1 : 0;
    const jsonl = /\.(?:jsonl|ndjson)$/i.test(file);
    if (jsonl && truncated && bytes[0] !== 10) {
      const newline = bytes.subarray(0, read).indexOf(10);
      offset = newline === -1 ? read : newline + 1;
    }
    // Avoid a UTF-8 continuation byte at the start of a plain-text window.
    while (offset < read && (bytes[offset]! & 0xc0) === 0x80) offset++;
    let text = bytes.toString('utf8', offset, read);
    if (jsonl) {
      // A running client may still be writing the last record when the hook fires.
      text = text.split(/\r?\n/).filter(line => {
        if (!line.trim()) return false;
        try { JSON.parse(line); return true; } catch { return false; }
      }).join('\n');
    }
    return { text, truncated, tooSmall: false };
  } finally {
    closeSync(fd);
  }
}

export async function runAutosave(opts: RunAutosaveOpts): Promise<AutosaveReport> {
  const report: AutosaveReport = {
    created: 0, updated: 0, skipped: 0, linksCreated: 0,
    duplicatesInBatch: 0, errors: [],
  };

  const { text: transcript, truncated, tooSmall } = readTranscript(
    opts.transcriptPath, opts.minTranscriptBytes ?? 200, opts.maxTranscriptBytes ?? 200_000,
  );
  if (truncated) report.truncated = true;
  if (!transcript.trim()) {
    report.skipped = 1;
    report.skipReason = tooSmall ? 'too_small' : 'no_complete_records';
    return report;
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

  const attribution = { source_agent: process.env.ENGRAM_AGENT_ID?.trim() || 'autosave' };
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
          expected_version: existing.version,
          set: item.properties ?? {},
          summary: item.summary,
          confidence: item.confidence,
        }], attribution);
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
        }], attribution);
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
        opts.core.stateTree.link(linkOps, attribution);
        report.linksCreated += linkOps.length;
      }
    } catch (err) {
      report.errors.push(`${item.name}: ${(err as Error).message}`);
    }
  }

  return report;
}
