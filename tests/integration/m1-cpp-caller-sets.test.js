// ★ M1's C++ ARM: same-name symbols in two namespaces, caller sets proven DISJOINT.
//
// The JS arm closed at `m1-caller-sets-do-not-merge.test.js`. This is the C++ half, and it went
// untested for the same reason the JS half nearly did: **the fixture was unconfigured**.
//
// ⛔ TWO FIXTURES, ONE ROOT CAUSE. `identity-callers-js` shipped with no package.json/tsconfig.json,
// so tsserver treated each file as an isolated script — 0 CALLS edges. `identity-callers` ships with
// no compile_commands.json, so clangd has no index, `w.render()` lands on an External stub, and the
// caller sets are empty. Both times the missing PROJECT CONFIG made the feature look structurally
// impossible, and both times that was recorded as a fact about the system.
//
// ⚠ THE COMPILE DB IS GENERATED HERE, NOT TRACKED. Its `directory`/`file` entries are absolute, so a
// committed one would be wrong on every other machine. `-nostdinc++` keeps clangd off the system
// headers: the fixture includes nothing, and a missing include path is enough to make a TU fail to
// compile while background indexing still reports idle.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureFresh } from '../../mcp/stdio/freshness/orchestrator.js';
import { openDb } from '../../mcp/stdio/storage/db.js';
import { collect } from '../helpers/collect.js';

const FIXTURE = fileURLToPath(new URL('../fixtures/identity-callers', import.meta.url));
let repo;
let collected;

beforeAll(async () => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-m1-cpp-'));
  fs.cpSync(FIXTURE, repo, { recursive: true });
  const posix = (p) => p.split(path.sep).join('/');
  const db = ['src/widgets.cpp', 'src/callers.cpp'].map((f) => ({
    directory: posix(repo),
    file: posix(path.join(repo, f)),
    command: `clang++ -std=c++17 -nostdinc++ -c ${f}`,
  }));
  fs.writeFileSync(path.join(repo, 'compile_commands.json'), JSON.stringify(db, null, 1), 'utf8');
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  git('add', '.'); git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'i');
  await ensureFresh({ repoRoot: repo });
  collected = await collect({ repoRoot: repo, language: 'cpp', scope: 'all' });
}, 600000);

afterAll(() => { try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* handle */ } });

/** Who calls each `render`, by its full name: what the links in the graph say. */
const callerSets = () => {
  const db = openDb(path.join(repo, '.aify-graph', 'graph.sqlite'));
  try {
    const sets = {};
    for (const { target, caller } of db.all(`SELECT DISTINCT json_extract(t.extra, '$.qname') AS target, f.label AS caller
      FROM edges e JOIN nodes t ON t.id = e.to_id JOIN nodes f ON f.id = e.from_id
      WHERE e.relation = 'CALLS' AND e.provenance = 'LSP_VERIFIED' AND t.label = 'render' ORDER BY 1, 2`)) (sets[target] ??= []).push(caller);
    return sets;
  } finally { db.close(); }
};

describe('M1 C++ arm — caller sets for same-named symbols do not merge', () => {
  // ⛔ THIS ASSERTION MUST COME FIRST. Without a live clangd spine every set below is empty, and two
  // EMPTY sets trivially "do not merge" — the vacuous pass this repo has produced before.
  it('POSITIVE CONTROL: clangd indexed the fixture and produced CALLS edges', () => {
    expect(collected?.status, 'the collection must succeed').toBe('ok');
    expect(collected?.imported?.recordsImported ?? 0,
      'records must be imported, or every absence below is about the collection').toBeGreaterThan(0);
    expect(collected?.imported?.edgesCreated ?? 0,
      'CALLS edges must exist, or a disjoint result below is vacuous').toBeGreaterThan(0);
  });

  it('★ each caller is linked to its own class only', () => {
    expect(callerSets()).toEqual({ 'src.widgets.alpha.Widget.render': ['alphaCaller'], 'src.widgets.beta.Widget.render': ['betaCaller'] });
  });
});
