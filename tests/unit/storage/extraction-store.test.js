import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../../mcp/stdio/storage/db.js';
import { ExtractionStore } from '../../../mcp/stdio/storage/extraction-store.js';

let dir; let db; let store;
const READ = { nodes: [{ id: 'n', label: 'größe' }], edges: [], refs: [{ target: 'x', importMap: { x: { source: './x' } } }] };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'apg-extractions-'));
  db = openDb(join(dir, 'graph.sqlite'));
  store = ExtractionStore.create(db, 'v1');
  store.write('a.js', 'text', READ);
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

it('gives back what was read from the same text of the same file by the same version, and nothing else', () => {
  expect(store.read('a.js', 'text')).toEqual(READ);
  expect(store.read('a.js', 'text '), 'another text').toBeNull();
  expect(store.read('b.js', 'text'), 'another file: ids and links hold the path').toBeNull();
  expect(new ExtractionStore(db, 'v2').read('a.js', 'text'), 'another extractor').toBeNull();
});

it('a damaged row is read again from the file, not a missing file', () => {
  db.run("UPDATE file_extractions SET extraction = x'00ff'");
  expect(store.read('a.js', 'text')).toBeNull();
});

it('forgets the files that are gone', () => {
  store.write('b.js', 'text', READ);
  store.keepOnly(['b.js']);
  expect([store.read('a.js', 'text'), store.read('b.js', 'text')]).toEqual([null, READ]);
});

it('is read where a build kept one, and its absence is no error', () => {
  expect(ExtractionStore.existing(db, 'v1').read('a.js', 'text')).toEqual(READ);
  db.exec('DROP TABLE file_extractions');
  expect(ExtractionStore.existing(db, 'v1')).toBeNull();
});
