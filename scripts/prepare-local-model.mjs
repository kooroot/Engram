// Release/build step only. The npm package contains the finished, read-only
// index. No download, compiled extension or tokenizer dependency at runtime.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, existsSync, renameSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const revision = '6221f95907a4522e78e9e7663ec65bf86edcffa7';
const base = 'https://huggingface.co/minishlab/blink-multilingual-64M-int8/resolve/' + revision;
const output = fileURLToPath(new URL('../models/blink-64m-int8.sqlite', import.meta.url));
const source = process.argv[2]; // optional directory of already downloaded upstream files
// SQLite headers and free space vary across SQLite builds. Verify every
// token/vector pair in binary collation order, independent of page layout.
const modelDigest = 'b5293d7a825924b9d17de7921ab6188f34d23d218c160756ce0c9429cb00e72c';
const hashes = {
  'tokenizer.json': 'ef35c27d219591f17dede1e0c14f4c5b9ccf5240faad4b1bb24bcbf51470b97d',
  'model.safetensors': '728507cfe6788644c6186c18d883c3804468cd14fa317d938a596c12b34df88d',
};

async function load(name) {
  let bytes;
  if (source) {
    bytes = readFileSync(path.join(source, name));
  } else {
    const response = await fetch(base + '/' + name, { signal: AbortSignal.timeout(240_000) });
    if (!response.ok) throw new Error(name + ': HTTP ' + response.status);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (createHash('sha256').update(bytes).digest('hex') !== hashes[name]) {
    throw new Error('Wrong SHA-256 for ' + name);
  }
  return bytes;
}

function verify(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const info = db.prepare('SELECT revision FROM model').get();
    const digest = createHash('sha256');
    for (const table of ['words', 'phrases']) {
      digest.update(table);
      for (const row of db.prepare('SELECT token, vector FROM ' + table + ' ORDER BY token').iterate()) {
        digest.update(row.token).update('\0').update(row.vector);
      }
    }
    if (info.revision !== revision || digest.digest('hex') !== modelDigest
      || db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') {
      throw new Error('Invalid packaged model, rebuild it with the pinned source files.');
    }
  } finally {
    db.close();
  }
}

async function build() {
  if (!source && existsSync(output)) return verify(output);
  const tokenizer = JSON.parse((await load('tokenizer.json')).toString());
  const tensor = await load('model.safetensors');
  const offset = 8 + Number(tensor.readBigUInt64LE(0));
  const { embeddings } = JSON.parse(tensor.subarray(8, offset).toString());
  if (embeddings.dtype !== 'I8' || embeddings.shape.join(',') !== '250000,256'
    || embeddings.data_offsets.join(',') !== '0,64000000' || tensor.length !== offset + 64000000) {
    throw new Error('Unexpected Blink tensor layout');
  }

  mkdirSync(path.dirname(output), { recursive: true });
  const tmp = output + '.' + process.pid + '.tmp';
  try {
    const db = new DatabaseSync(tmp);
    try {
      db.exec('BEGIN IMMEDIATE; CREATE TABLE model(revision TEXT NOT NULL)');
      db.prepare('INSERT INTO model VALUES (?)').run(revision);
      // Keep the WordPiece vocabulary and the unnormalized East Asian
      // multi-character matches separate. Each leaf holds its int8 row.
      const words = Object.entries(tokenizer.model.vocab);
      const phrases = tokenizer.added_tokens.filter(t => !t.special).map(t => [t.content, t.id]);
      if (words.length !== 220000 || phrases.length !== 30000) throw new Error('Unexpected vocabulary size');
      for (const [table, entries] of [['words', words], ['phrases', phrases]]) {
        db.exec('CREATE TABLE ' + table + '(token TEXT PRIMARY KEY, vector BLOB NOT NULL) WITHOUT ROWID');
        const insert = db.prepare('INSERT INTO ' + table + ' VALUES (?, ?)');
        entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
        for (const [token, id] of entries) {
          const start = offset + 256 * id;
          insert.run(token, tensor.subarray(start, start + 256));
        }
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    verify(tmp);
    renameSync(tmp, output);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

await build();
