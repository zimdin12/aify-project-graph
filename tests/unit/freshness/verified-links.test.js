// The links a language server confirmed must outlive a commit to another file. Before, one ordinary commit could remove
// every one of them, and each answer about callers fell back to matching names until somebody collected again.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { importCodeIntel } from '../../../mcp/stdio/ingest/code-intel/importer.js';
import { openDb } from '../../../mcp/stdio/storage/db.js';

const COLLECTION = new URL('../../fixtures/code-intel/v02/cpp-basic-collection.json', import.meta.url);
let base; let repo;
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const write = (path, text) => writeFileSync(join(repo, path), text);
const commit = () => { git('add', '-A'); git('commit', '-qm', 'x'); };
const withDb = (use) => { const db = openDb(join(repo, '.aify-graph', 'graph.sqlite')); try { return use(db); } finally { db.close(); } };
const confirmed = () => withDb((db) => db.get("SELECT count(*) AS c FROM edges WHERE provenance = 'LSP_VERIFIED'").c);

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'apg-verified-'));
  repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  write('.gitignore', '.aify-graph/\n');
  write('src/foo.cpp', 'namespace ns {\n\n\n\n\n\n\n\n\n\n\nint foo(int x) {\n  return x;\n}\n}\n');
  write('src/bar.cpp', '#include "foo.h"\nint use() {\n  //\n  //\n  //\n  //\n  return ns::foo(1);\n}\n');
  write('src/other.cpp', 'int other() { return 1; }\n');
  commit();
  await ensureFresh({ repoRoot: repo });
  const collection = JSON.parse(readFileSync(COLLECTION, 'utf8'));
  collection.session = { ...collection.session, indexedCommit: git('rev-parse', 'HEAD') };
  writeFileSync(join(base, 'collection.json'), JSON.stringify(collection));
  withDb((db) => importCodeIntel(join(base, 'collection.json'), db));
  expect(confirmed(), 'precondition: the collection confirms a link').toBeGreaterThan(0);
});
afterEach(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* win lock */ } });

it('★★★ stay after a commit to another file', async () => {
  const before = confirmed();
  write('src/other.cpp', 'int other() { return 1; }\nint more() { return 2; }\n'); commit();
  expect((await ensureFresh({ repoRoot: repo })).processedFiles).toEqual(['src/other.cpp']);
  expect(confirmed()).toBe(before);
});

it.each([['a commit', true], ['an edit that is not committed', false]])('★★★ go when the calling file changed by %s, because its lines may have moved', async (_, committed) => {
  appendFileSync(join(repo, 'src/bar.cpp'), 'int added() { return 3; }\n'); if (committed) commit();
  await ensureFresh({ repoRoot: repo });
  expect(confirmed()).toBe(0);
});
