// ⛔ AN UNTRACKED FILE THE GRAPH ALREADY HOLDS MUST KEEP BEING REFRESHED.
//
// The deferral (`shouldDeferUntrackedFreshness`, 00169db "avoid untracked refresh churn") exists to
// keep scratch files, build output and half-written experiments OUT of the graph. It was never meant
// to freeze a file the graph is already answering questions about.
//
// ⚠ REGRESSION, introduced in a665e99 and fixed 2026-09-03. The body had become
// `return Boolean(entry?.untracked)` — deferring EVERY untracked file — and the two now-unused
// parameters were the fingerprint of the lost `getNodesByFile` condition.
//
// Measured before the fix: a file indexed by a full rebuild, then edited while still untracked, never
// picked the edit up. The graph kept answering with content that no longer existed on disk while
// every freshness signal stayed green — the worst shape of wrong for an agent.
//
// ⚠ BOTH HALVES ARE PINNED HERE ON PURPOSE. Fixing this by deleting the deferral would have been
// easy and wrong: it would drag every scratch file into the graph. The second test is what stops
// that "fix".
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
let repo = null;
afterEach(() => { if (repo) { rmSync(repo, { recursive: true, force: true }); repo = null; } });

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'apg-untracked-scope-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'base.js'), 'export function baseFn(){return 0;}\n');
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: 'pipe' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  git('add', '-A'); git('commit', '-qm', 'base');
  return dir;
}

async function hasSymbol(dir, label) {
  const { openExistingDb } = await import('../../../mcp/stdio/storage/db.js');
  const db = openExistingDb(join(dir, '.aify-graph', 'graph.sqlite'));
  try { return (db.get('SELECT COUNT(*) AS c FROM nodes WHERE label = $l', { l: label })?.c ?? 0) > 0; }
  finally { db.close?.(); }
}

describe('the untracked deferral is scoped to files the graph does NOT already hold', () => {
  it('★★★ an edit to an ALREADY-INDEXED untracked file is still picked up', async () => {
    const { graphIndex } = await import('../../../mcp/stdio/query/verbs/index.js');
    repo = makeRepo();

    // A full rebuild DOES include untracked files, so this is how such a file gets into the graph.
    writeFileSync(join(repo, 'src', 'note.js'), 'export function scopeOriginal(){return 1;}\n');
    await graphIndex({ repoRoot: repo, force: true });
    expect(await hasSymbol(repo, 'scopeOriginal'),
      'precondition: force:true must index the untracked file, or this proves nothing').toBe(true);

    // Edit it while it is STILL untracked, then run an INCREMENTAL index.
    writeFileSync(join(repo, 'src', 'note.js'),
      'export function scopeOriginal(){return 1;}\nexport function scopeAfterEdit(){return 2;}\n');
    await graphIndex({ repoRoot: repo, force: false });

    expect(await hasSymbol(repo, 'scopeAfterEdit'),
      'the graph is answering with content that no longer matches disk, and reporting itself fresh')
      .toBe(true);
  }, 120_000);

  it('⛔ but a BRAND-NEW untracked file is still deferred — the churn the deferral exists to avoid', async () => {
    // The guard against "fixing" the above by deleting the deferral. Scratch files, build output and
    // half-written experiments must stay out until they are committed.
    const { graphIndex } = await import('../../../mcp/stdio/query/verbs/index.js');
    repo = makeRepo();
    await graphIndex({ repoRoot: repo, force: false });
    expect(await hasSymbol(repo, 'baseFn'), 'control: the graph was built at all').toBe(true);

    writeFileSync(join(repo, 'src', 'scratch.js'), 'export function scopeScratch(){return 3;}\n');
    await graphIndex({ repoRoot: repo, force: false });

    expect(await hasSymbol(repo, 'scopeScratch'),
      'a brand-new untracked file must NOT be dragged in by an incremental run').toBe(false);
  }, 120_000);

  // The filesystem sweep and the framework plugins list files themselves. Whatever one of them takes from a new file also
  // counts as "the graph holds it", so the refresh after that reads the whole file.
  it.each([
    ['a route', 'src/scratch.js', "const app = require('express')();\napp.get('/scratch', scratchHandler);\nfunction scratchHandler(){}\n"],
    ['a build target', 'tools/CMakeLists.txt', 'add_executable(scratch_tool scratch.c)\n'],
    ['a document', 'SCRATCH.md', '# Scratch\n'],
    ['an entry point', 'main.js', 'export function scratchMain(){}\n'],
  ])('leaves %s of a new untracked file out at the next commits, and reads it once it is committed', async (_what, path, text) => {
    const { graphIndex } = await import('../../../mcp/stdio/query/verbs/index.js');
    const { openExistingDb } = await import('../../../mcp/stdio/storage/db.js');
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' });
    const paths = () => {
      const db = openExistingDb(join(repo, '.aify-graph', 'graph.sqlite'));
      try { return new Set(db.all("SELECT DISTINCT file_path FROM nodes WHERE type != 'Directory'").map((row) => row.file_path)); }
      finally { db.close?.(); }
    };
    const commitAndRefresh = async (name) => {
      writeFileSync(join(repo, 'src', `${name}.js`), `const app = require('express')();\napp.get('/${name}', ${name});\nfunction ${name}(){}\n`);
      git('add', `src/${name}.js`);
      git('commit', '-qm', name);
      await graphIndex({ repoRoot: repo, force: false });
      return paths();
    };

    repo = makeRepo();
    writeFileSync(join(repo, 'package.json'), '{ "dependencies": { "express": "4" } }\n');
    git('add', '-A');
    git('commit', '-qm', 'express');
    await graphIndex({ repoRoot: repo, force: false });

    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
    for (const name of ['first', 'second']) {
      const held = await commitAndRefresh(name);
      expect(held, 'control: the refresh read what was committed').toContain(`src/${name}.js`);
      expect(held).not.toContain(path);
    }

    git('add', '-A');
    git('commit', '-qm', 'no longer scratch');
    await graphIndex({ repoRoot: repo, force: false });
    expect(paths()).toContain(path);
  }, 120_000);

  it('keeps the committed build targets and exactly their links beside an untracked copy of them', async () => {
    const { graphIndex } = await import('../../../mcp/stdio/query/verbs/index.js');
    const { openExistingDb } = await import('../../../mcp/stdio/storage/db.js');
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' });
    const build = () => {
      const db = openExistingDb(join(repo, '.aify-graph', 'graph.sqlite'));
      try {
        return {
          targets: db.all("SELECT label, file_path AS path FROM nodes WHERE type IN ('BuildTarget', 'BuildTest') ORDER BY label").map(({ label, path }) => `${label} in ${path}`),
          links: db.all("SELECT f.label AS a, e.relation AS r, t.label AS b FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id WHERE e.extractor = 'cmake' ORDER BY r").map(({ a, r, b }) => `${a} ${r} ${b}`),
        };
      } finally { db.close?.(); }
    };
    const CMAKE = 'add_library(core core.cpp)\nadd_executable(app main.cpp)\ntarget_link_libraries(app core)\nadd_test(NAME app_test COMMAND app)\n';
    repo = makeRepo();
    mkdirSync(join(repo, 'app'));
    writeFileSync(join(repo, 'app', 'CMakeLists.txt'), CMAKE);
    git('add', '-A');
    git('commit', '-qm', 'build');
    await graphIndex({ repoRoot: repo, force: false });
    const before = build();
    expect(before).toEqual({
      targets: ['app in app/CMakeLists.txt', 'app_test in app/CMakeLists.txt', 'core in app/CMakeLists.txt'],
      links: ['app LINKS core', 'app_test RUNS app'],
    });

    // The names of the folders put one copy before and one after the committed file, in whatever order they are read.
    for (const copy of ['aaa', 'zzz']) { mkdirSync(join(repo, copy)); writeFileSync(join(repo, copy, 'CMakeLists.txt'), CMAKE); }
    // Both ends of this link are committed targets.
    writeFileSync(join(repo, 'extra.cmake'), 'target_link_libraries(core app)\n');
    for (const name of ['one', 'two']) {
      writeFileSync(join(repo, 'src', `${name}.js`), `export function ${name}(){}\n`);
      git('add', `src/${name}.js`);
      git('commit', '-qm', name);
      await graphIndex({ repoRoot: repo, force: false });
      expect(await hasSymbol(repo, name), 'control: the refresh ran').toBe(true);
      expect(build()).toEqual(before);
    }
  }, 120_000);
});
