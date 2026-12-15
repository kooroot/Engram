import { fileURLToPath } from 'node:url';
import { openDatabase, type DbStatement } from '../db/driver.js';
import type { EmbeddingProvider } from './index.js';

export const LOCAL_DIMENSION = 256;
export const LOCAL_MODEL = 'blink-multilingual-64M-int8@6221f959';
const MODEL = fileURLToPath(new URL('../../models/blink-64m-int8.sqlite', import.meta.url));
const MAX_TOKENS = 8192;
type Piece = { token: string; vector: Uint8Array };

// Blink uses greedy WordPiece. The greatest key <= the input shares at least
// as much of its prefix as any shorter matching key. Skip directly to that
// common prefix rather than querying once per character in a long word.
function longest(stmt: DbStatement, input: string, prefix = ''): Piece | undefined {
  let key = prefix + input;
  while (key.length > prefix.length) {
    const row = stmt.get(key) as Piece | undefined;
    if (!row || row.token.length <= prefix.length) return;
    if (key.startsWith(row.token)) return row;
    let i = 0;
    while (i < key.length && key[i] === row.token[i]) i++;
    if (i && /[\uD800-\uDBFF]/.test(key[i - 1])) i--;
    key = key.slice(0, i);
  }
}

// Tokenization is specific to the pinned Blink vocabulary. Its 30k Japanese
// and Chinese added tokens match before BERT normalization and splitting.
function* pieces(text: string, words: DbStatement, phrases: DbStatement): Generator<Uint8Array> {
  function* wordPieces(chunk: string) {
    const clean = chunk.replace(/[\t\r\n]/g, ' ').replace(/[\p{Cc}\p{Cf}\uFFFD]/gu, '')
      .toLowerCase().replace(/[\p{Script=Han}\p{P}\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/gu, ' $& ');
    for (const [word] of clean.matchAll(/\S{1,100}/gu)) {
      let rest = word;
      const tokens: Uint8Array[] = [];
      while (rest) {
        const prefix = tokens.length ? '##' : '';
        const row = longest(words, rest, prefix);
        if (!row) break; // Unknown pieces discard the whole word.
        tokens.push(row.vector);
        rest = rest.slice(row.token.length - prefix.length);
      }
      if (!rest) yield* tokens;
    }
  }

  let start = 0;
  const candidates = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー・]/gu;
  for (let m; (m = candidates.exec(text));) {
    const phrase = longest(phrases, text.slice(m.index, m.index + 8));
    if (!phrase) continue;
    yield* wordPieces(text.slice(start, m.index));
    yield phrase.vector;
    start = candidates.lastIndex = m.index + phrase.token.length;
  }
  yield* wordPieces(text.slice(start));
}

function encode(text: string, words: DbStatement, phrases: DbStatement): number[] {
  const sum = new Array<number>(LOCAL_DIMENSION).fill(0);
  let count = 0;
  // Bound normalization as well as output tokens for unusually large memories.
  for (const bytes of pieces(text.slice(0, MAX_TOKENS * 8), words, phrases)) {
    if (bytes.byteLength !== LOCAL_DIMENSION) throw new Error('Corrupt local embedding row');
    const vector = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < sum.length; i++) sum[i] += vector[i];
    if (++count === MAX_TOKENS) break;
  }
  // L2 normalization cancels the divisor in mean pooling.
  const norm = Math.hypot(...sum);
  return norm ? sum.map(value => value / norm) : sum;
}

/** Offline multilingual embeddings. Only touched pages enter SQLite's bounded
 * cache. No full tokenizer JSON, model-sized heap, or resident worker per MCP. */
export class LocalEmbeddingProvider implements EmbeddingProvider {
  readonly dimension = LOCAL_DIMENSION;

  async embed(text: string): Promise<number[]> {
    return (await this.embedBatch([text]))[0];
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const db = openDatabase(MODEL, { readonly: true });
    try {
      const words = db.prepare('SELECT token, vector FROM words WHERE token <= ? ORDER BY token DESC LIMIT 1');
      const phrases = db.prepare('SELECT token, vector FROM phrases WHERE token <= ? ORDER BY token DESC LIMIT 1');
      return db.transaction(() => texts.map(text => encode(text, words, phrases))).deferred();
    } finally {
      db.close();
    }
  }
}
