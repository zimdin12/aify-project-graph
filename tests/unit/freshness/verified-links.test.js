// A link a language server confirmed stays only while nothing it could depend on changed. A call reaches its target through
// other files, so "both ends are unchanged" once certified a call against a definition it no longer meant.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lostVerifiedLinks } from '../../../mcp/stdio/freshness/verified-links.js';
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
  write('src/mode.inc', '#define ENABLE 1\n');
  commit();
  await ensureFresh({ repoRoot: repo });
  const collection = JSON.parse(readFileSync(COLLECTION, 'utf8'));
  collection.session = { ...collection.session, indexedCommit: git('rev-parse', 'HEAD'), uncommitted: {} };
  writeFileSync(join(base, 'collection.json'), JSON.stringify(collection));
  withDb((db) => importCodeIntel(join(base, 'collection.json'), db));
  expect(confirmed(), 'precondition: the collection confirms a link').toBeGreaterThan(0);
});
afterEach(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* win lock */ } });

const agreesWithForce = async () => { const refreshed = confirmed(); await ensureFresh({ repoRoot: repo, force: true }); expect(confirmed(), 'a forced build says the same').toBe(refreshed); return refreshed; };

it('★★★ stay after a commit of Markdown', async () => {
  const before = confirmed();
  write('README.md', '# Text\n'); commit();
  await ensureFresh({ repoRoot: repo });
  expect(await agreesWithForce()).toBe(before);
});

it.each([
  ['a file between the two ends, committed', 'src/other.cpp', true], ['the calling file, not committed', 'src/bar.cpp', false],
  ['an included file the server is never asked about', 'src/mode.inc', true], ['the same, not committed', 'src/mode.inc', false],
  ['the configuration', '.clangd', true], ['a file nothing here reads', 'data.bin', true], ['what is ignored', '.aifyignore', true],
])('★★★ go when %s changed, because the call may mean something else now', async (_, path, committed) => {
  writeFileSync(join(repo, path), 'src/none\n', { flag: 'a' }); if (committed) commit();
  await ensureFresh({ repoRoot: repo });
  expect(await agreesWithForce()).toBe(0);
});

it('★★★ come back when an edit is taken back', async () => {
  const before = confirmed();
  appendFileSync(join(repo, 'src/bar.cpp'), 'int added() { return 3; }\n');
  await ensureFresh({ repoRoot: repo });
  expect(confirmed()).toBe(0);
  git('checkout', '-q', '--', 'src/bar.cpp');
  await ensureFresh({ repoRoot: repo });
  expect(await agreesWithForce()).toBe(before);
});

it.each(['src/bar.cpp', 'src/foo.cpp'])('★★★ never bring back %s when the graph leaves it out', async (path) => {
  writeFileSync(join(repo, '.git', 'info', 'exclude'), `${path}\n`);
  git('rm', '-q', '--cached', path); git('commit', '-qm', 'out');
  const head = git('rev-parse', 'HEAD');
  withDb((db) => db.run('UPDATE code_intel_collections SET indexed_commit = $head', { head }));
  await ensureFresh({ repoRoot: repo, force: true });
  expect(withDb((db) => db.all('SELECT type FROM nodes WHERE file_path = $path', { path }))).toEqual([]);
  expect(confirmed()).toBe(0);
});

it('★★ a language that lost some of its links is named as lost, with both numbers, and never as kept', () => {
  const told = lostVerifiedLinks({ python: 5, cpp: 3 }, { python: 2, cpp: 3 }, 'f'.repeat(40));
  expect(told).toMatchObject({ languages: ['python'], stillConfirmed: ['cpp'] });
  expect(told.hint).toContain('python (5 before, 2 now)');
  expect(lostVerifiedLinks({ python: 5 }, { python: 5 }, 'f'.repeat(40))).toBeNull();
});
