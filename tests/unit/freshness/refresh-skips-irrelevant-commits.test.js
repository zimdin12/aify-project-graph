// A commit that cannot change the graph must not cost a rebuild, and one that can must never be skipped.
//
// The judge is a clean rebuild of the same commit: whatever the refresh decided, both graphs must be equal. The graph
// generation says which path ran: it moves on every rebuild and stays put on a skip.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
const { openDb } = await import('../../../mcp/stdio/storage/db.js');

const APP = "const express = require('express');\nconst app = express();\nfunction home(req, res) { res.end(); }\napp.get('/old', home);\n";
let base; let repo;
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const write = (path, text) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
const commit = ({ add = true } = {}) => { if (add) git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'change'); };
const manifestOf = (dir) => JSON.parse(readFileSync(join(dir, '.aify-graph', 'manifest.json'), 'utf8'));

function graphOf(dir) {
  const db = openDb(join(dir, '.aify-graph', 'graph.sqlite'));
  try {
    return {
      nodes: db.all('SELECT id, type, label, file_path, start_line, extra FROM nodes ORDER BY id')
        // A community's number is an arbitrary label for a group, not part of what the graph says.
        .map((n) => ({ ...n, extra: { ...JSON.parse(n.extra || '{}'), community_id: undefined } })),
      edges: db.all('SELECT from_id, to_id, relation, source_file, source_line FROM edges ORDER BY from_id, to_id, relation, source_line'),
      unresolved: db.all('SELECT * FROM unresolved_refs').map((r) => JSON.stringify({ ...r, id: undefined, rowid: undefined })).sort(),
    };
  } finally { db.close(); }
}

/** Refresh after a commit, and a clean rebuild of the same commit elsewhere. */
async function refreshAndRebuild() {
  const before = manifestOf(repo).generation;
  await ensureFresh({ repoRoot: repo });
  const clean = join(base, 'clean', 'repo');
  git(base, '-c', 'core.autocrlf=false', 'clone', '-q', repo, clean);
  await ensureFresh({ repoRoot: clean, force: true });
  const skipped = manifestOf(repo).generation === before;
  expect(graphOf(repo), 'the refreshed graph equals a clean rebuild').toEqual(graphOf(clean));
  expect(manifestOf(repo).commit, 'the graph says which commit it describes').toBe(git(repo, 'rev-parse', 'HEAD'));
  return { skipped };
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'apg-irrelevant-'));
  repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q'); git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'core.autocrlf', 'false');
  write('.gitignore', '.aify-graph/\n');
  write('src/a.js', "import logo from './logo.vue';\nexport function a() { return missing(logo); }\n");
  write('game/player.lua', 'function hit() end\n');
  write('only/here.lua', 'function alone() end\n');
  write('lib/tool.js', 'export function tool() { return 1; }\n');
  write('lib/made.gen.js', 'export function made() { return 1; }\n');
  write('vendor/kept.js', 'export function kept() { return 1; }\n');
  write('src/user.js', "import { tool } from '../lib/tool.js';\nimport { made } from '../lib/made.gen.js';\nexport function user() { return tool() + made(); }\n");
  write('src/app.js', APP);
  write('package.json', '{"dependencies":{"express":"^4"}}\n');
  write('README.md', '# Repo\n\nSee `game/player.lua`, `src/logo.vue` and `src/a.js`.\n');
  commit();
  await ensureFresh({ repoRoot: repo });
});
afterEach(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* win lock */ } });

describe('a commit that cannot change the graph is skipped', () => {
  it.each([
    ['edits a file nothing reads', () => write('game/player.lua', 'function hit() return 1 end\n')],
    ['adds one to a folder the graph has, even one that code and a document name', () => write('src/logo.vue', '<b/>\n')],
    ['adds one at the top level', () => write('icon.lua', 'x\n')],
  ])('★★★ %s', async (_, change) => {
    change(); commit();
    expect(await refreshAndRebuild()).toEqual({ skipped: true });
  }, 60_000);
});

describe('a commit that can change the graph is not', () => {
  it.each([
    ['adds a file nothing reads in a NEW folder, which gets a node', () => write('levels/one.lua', 'x\n')],
    ['deletes the last file in a folder, whose node goes', () => unlinkSync(join(repo, 'only', 'here.lua'))],
    ['changes which files are indexed', () => write('.aifyignore', 'game\n')],
    ['ignores a folder of code that other code uses', () => write('.aifyignore', 'lib\n')],
    ['ignores one kind of file', () => write('.aifyignore', '**/*.gen.js\n')],
    ['ignores a folder in .gitignore', () => write('.gitignore', '.aify-graph/\nlib\n')],
    ['reads a folder that is left out by default', () => write('.aifyinclude', 'vendor\n')],
    ['ignores a folder and edits the code that used it', () => { write('.aifyignore', 'lib\n'); write('src/user.js', 'export function user() { return 1; }\n'); }],
    ['adds a CMake file, read by a plugin and by no extractor', () => write('build.cmake', 'add_library(core src/core.cpp)\n')],
    ['adds a Kotlin file, read by a plugin and by no extractor', () => write('src/App.kt', '@RestController\nclass App { @GetMapping("/hi") fun hi() = 1 }\n')],
    ['edits a document', () => write('README.md', '# Repo\n\nSee `src/a.js`.\n')],
    ['edits only the text inside a function, where a route has its path', () => write('src/app.js', APP.replace('/old', '/new'))],
    ['edits code', () => write('src/a.js', 'export function b() { return 2; }\n')],
    ['edits code and a file nothing reads together', () => { write('src/a.js', 'export function c() { return 3; }\n'); write('game/player.lua', 'x\n'); }],
  ])('★★★ %s', async (_, change) => {
    change(); commit();
    expect(await refreshAndRebuild()).toEqual({ skipped: false });
  }, 60_000);
});

it('★★★ an uncommitted edit is read once, and the next edit of the same file is read again', async () => {
  const read = async () => { const { generation } = manifestOf(repo); await ensureFresh({ repoRoot: repo }); return manifestOf(repo).generation - generation; };
  const names = () => graphOf(repo).nodes.filter((n) => n.file_path === 'lib/tool.js' && n.type === 'Function').map((n) => n.label);
  write('lib/tool.js', 'export function first() { return 1; }\n');
  write('README.md', '# Repo\n\nNot committed.\n');
  expect([await read(), names()]).toEqual([1, ['first']]);
  expect(await read(), 'nothing changed since').toBe(0);
  write('lib/tool.js', 'export function second() { return 1; }\n');
  expect([await read(), names()]).toEqual([1, ['second']]);
  commit();
  expect(await read(), 'the commit holds what the graph was built from').toBe(0);
  expect(manifestOf(repo).commit).toBe(git(repo, 'rev-parse', 'HEAD'));
}, 60_000);

it('★★★ a new file git does not know waits for its commit, also when a refresh reads something else', async () => {
  const held = () => graphOf(repo).nodes.filter((n) => n.type === 'File' && n.file_path.startsWith('src/')).map((n) => n.file_path).sort();
  write('src/scratch.js', 'export function scratch() { return 1; }\n');
  write('src/a.js', 'export function b() { return 2; }\n'); git(repo, 'commit', '-qm', 'a', 'src/a.js');
  await ensureFresh({ repoRoot: repo });
  expect(held()).toEqual(['src/a.js', 'src/app.js', 'src/user.js']);
  commit();
  await ensureFresh({ repoRoot: repo });
  expect(held()).toEqual(['src/a.js', 'src/app.js', 'src/scratch.js', 'src/user.js']);
}, 60_000);

describe('git says which files are ignored, and a refresh follows it', () => {
  it.each([
    ['takes back one file of an ignored folder with "!"', () => { write('.gitignore', '.aify-graph/\nlib/*\n!lib/tool.js\n'); git(repo, 'rm', '-rq', '--cached', 'lib'); commit(); }, ['lib/tool.js'], ['lib/made.gen.js']],
    ['ignores a folder at the top only', () => { write('src/lib/deep.js', 'export function deep() { return 1; }\n'); write('.gitignore', '.aify-graph/\n/lib/\n'); git(repo, 'rm', '-rq', '--cached', 'lib'); commit(); }, ['src/lib/deep.js'], ['lib/tool.js']],
    ['ignores a file in the .gitignore of its own folder', () => { write('lib/.gitignore', 'made.*\n'); git(repo, 'rm', '-q', '--cached', 'lib/made.gen.js'); commit(); }, ['lib/tool.js'], ['lib/made.gen.js']],
    ['ignores a folder whose files git already tracks', () => { write('.gitignore', '.aify-graph/\nlib\n'); commit(); }, ['lib/tool.js', 'lib/made.gen.js'], []],
    ['tracks a file that a rule ignores', () => { write('.gitignore', '.aify-graph/\n*.new.js\n'); write('src/x.new.js', 'export function x() { return 1; }\n'); git(repo, 'add', '-f', 'src/x.new.js'); commit(); }, ['src/x.new.js'], []],
    ['stops tracking a file that a rule ignores', () => { write('.gitignore', '.aify-graph/\nmade.*\n'); commit(); git(repo, 'rm', '-q', '--cached', 'lib/made.gen.js'); commit({ add: false }); }, ['lib/tool.js'], ['lib/made.gen.js']],
    ['adds files with a space and with letters outside ASCII', () => { write('src/two words.js', 'export function two() { return 1; }\n'); write('src/größe.js', 'export function size() { return 1; }\n'); commit(); }, ['src/two words.js', 'src/größe.js'], []],
  ])('★★★ a commit that %s', async (_, change, held, gone) => {
    change();
    await refreshAndRebuild();
    const files = graphOf(repo).nodes.filter((n) => n.type === 'File').map((n) => n.file_path);
    for (const file of held) expect(files).toContain(file);
    for (const file of gone) expect(files).not.toContain(file);
  }, 60_000);
});

it('★★★ every document is linked from its folder after a full rebuild, and after a refresh that edits it', async () => {
  const linked = () => {
    const db = openDb(join(repo, '.aify-graph', 'graph.sqlite'));
    try {
      return db.all(`SELECT d.file_path AS folder FROM edges e JOIN nodes d ON d.id = e.from_id JOIN nodes f ON f.id = e.to_id
        WHERE e.relation = 'CONTAINS' AND f.file_path = 'README.md'`);
    } finally { db.close(); }
  };
  await ensureFresh({ repoRoot: repo, force: true });
  expect(linked()).toEqual([{ folder: '.' }]);
  write('README.md', '# Repo\n\nEdited.\n'); commit();
  await ensureFresh({ repoRoot: repo });
  expect(linked()).toEqual([{ folder: '.' }]);
}, 60_000);

