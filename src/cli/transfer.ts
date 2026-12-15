import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { JSONParser } from '@streamparser/json';
import type { Config } from '../config/index.js';
import { openDatabase, type DbAdapter } from '../db/driver.js';
import {
  BUNDLE_SECTIONS, exportRows, importBundleSchema, importValidatedRows, validateImportRow,
  type BundleSection, type ExportBundle, type ExportOptions, type ImportOptions, type TransferRows,
} from '../port.js';
import { createEngramCore } from '../service.js';

// Keep one SQLite read snapshot for the entire JSON document. Batching small
// rows avoids a write per event while pipeline respects slow readers.
function* jsonChunks(bundle: TransferRows) {
  const { version, namespace, exported_at } = bundle;
  yield JSON.stringify({ version, namespace, exported_at }).slice(0, -1);
  for (const section of BUNDLE_SECTIONS) {
    yield `,"${section}":[`;
    let chunk = '';
    let separator = '';
    for (const row of bundle[section]) {
      chunk += separator + JSON.stringify(row);
      separator = ',\n';
      if (chunk.length >= 64 * 1024) {
        yield chunk;
        chunk = '';
      }
    }
    yield chunk + ']';
  }
  yield '}\n';
}

export async function exportToStdout(config: Config, opts: ExportOptions): Promise<void> {
  const db = openDatabase(path.join(config.dataDir, config.dbFilename), { readonly: true });
  try {
    db.exec('BEGIN');
    await pipeline(jsonChunks(exportRows({ db, config }, opts)), process.stdout, { end: false });
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

// Stage input before opening the destination. The JSON sections can arrive in
// any order, but foreign keys require events before nodes and nodes before edges.
async function stageFile(db: DbAdapter, file: string): Promise<TransferRows> {
  db.exec('CREATE TABLE records (section TEXT, idx INTEGER, body TEXT, PRIMARY KEY(section, idx)) WITHOUT ROWID');
  const put = db.prepare('INSERT INTO records VALUES (?, ?, ?)');
  const header: Record<string, unknown> = Object.create(null);
  const parser = new JSONParser({ paths: ['$.*', '$.*.*'], keepStack: false });
  parser.onValue = ({ stack, parent, key, value }) => {
    if (stack.length === 1) {
      if (typeof key !== 'string' || key in header) throw new Error('Invalid or duplicate bundle field');
      header[key] = value;
      return;
    }
    const section = stack[1]?.key as BundleSection;
    if (!BUNDLE_SECTIONS.includes(section) || !Array.isArray(parent) || typeof key !== 'number') {
      throw new Error('Expected a bundle array');
    }
    validateImportRow(section, key, value);
    put.run(section, key, JSON.stringify(value));
    // The parent is the parser's live array. Release each staged record now.
    parent.length = 0;
  };
  db.exec('BEGIN');
  for await (const chunk of fs.createReadStream(file)) parser.write(chunk);
  if (!parser.isEnded) parser.end();
  const meta = importBundleSchema.parse(header);
  db.exec('COMMIT');

  function* rows<K extends BundleSection>(section: K): Generator<ExportBundle[K][number]> {
    const query = db.prepare('SELECT body FROM records WHERE section = ? ORDER BY idx');
    for (const row of query.iterate(section)) yield JSON.parse((row as { body: string }).body);
  }
  return {
    ...meta, nodes: rows('nodes'), edges: rows('edges'), events: rows('events'), history: rows('history'),
  };
}

export async function importFile(file: string, opts: ImportOptions) {
  using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'engram-import-'));
  const staging = openDatabase(path.join(dir.path, 'rows.db'));
  try {
    const input = await stageFile(staging, file);
    const core = createEngramCore({ namespace: opts.targetNamespace ?? input.namespace });
    try {
      return importValidatedRows(core, input, opts);
    } finally {
      await core.closeAsync();
    }
  } finally {
    staging.close();
  }
}
