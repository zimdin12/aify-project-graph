// A link a language server confirmed stays only while nothing it could depend on changed. A call reaches its target through
// other files, so "both ends are unchanged" once certified a call against a definition it no longer meant.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { graphIndex } from '../../../mcp/stdio/query/verbs/index.js';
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

it.each([
  ['a document', 'README.md', '# Text\n'], ['code of another language', 'tools/run.py', 'def run():\n    return 1\n'],
])('★★★ stay after a commit of %s', async (_, path, text) => {
  const before = confirmed();
  mkdirSync(join(repo, 'tools'), { recursive: true }); write(path, text); commit();
  await ensureFresh({ repoRoot: repo });
  expect(await agreesWithForce()).toBe(before);
});

it.each([
  ['a file between the two ends, committed', 'src/other.cpp', true], ['the calling file, not committed', 'src/bar.cpp', false],
  ['an included file the server is never asked about', 'src/mode.inc', true], ['the same, not committed', 'src/mode.inc', false],
  ['the configuration', '.clangd', true], ['the build', 'CMakeLists.txt', true], ['what is ignored', '.aifyignore', true],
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

it.each([['python', 'tools/run.py', 'cpp'], ['cpp', 'src/other.cpp', 'python']])('★★★ graph_index names %s, whose links went, and not the language that kept them', async (lost, path, kept) => {
  mkdirSync(join(repo, 'tools')); write('tools/run.py', 'def run():\n    return 1\n'); commit();
  const made = JSON.parse(readFileSync(join(base, 'collection.json'), 'utf8'));
  for (const [language, provider] of [['cpp', 'cpp-clangd'], ['python', 'pyright']]) {
    writeFileSync(join(base, 'two.json'), JSON.stringify({ ...made, collectionId: `ci-${language}`, provider,
      session: { ...made.session, indexedCommit: git('rev-parse', 'HEAD') }, records: made.records.map((record) => ({ ...record, language })) }));
    withDb((db) => { importCodeIntel(join(base, 'two.json'), db); db.run("DELETE FROM code_intel_collections WHERE collection_id NOT IN ('ci-cpp', 'ci-python')"); });
  }
  expect((await graphIndex({ repoRoot: repo, force: true })).trustSpineDropped, 'nothing is lost yet').toBeNull();

  appendFileSync(join(repo, path), '\n'); commit();
  const answer = await graphIndex({ repoRoot: repo });
  expect(answer.trustSpineDropped).toMatchObject({ languages: [lost], stillConfirmed: [kept], collections: [{ language: lost }] });
  expect(answer.nextAction).toContain(`graph_collect_code_intel for ${lost}:`);
  expect((await graphIndex({ repoRoot: repo, force: true })).trustSpineDropped.languages, 'said again after a full rebuild').toEqual([lost]);
});
