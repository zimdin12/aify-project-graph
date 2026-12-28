// ★ M1's STOP CONDITION, as a test: a same-name-different-symbol fixture proves the caller sets
// DO NOT MERGE.
//
// This is the one thing grep structurally cannot do. Two classes named `Widget`, each with a
// `render` method, each called from a different function. `grep -n render` returns both call sites
// with nothing to say which belongs to which class. A graph that cannot separate them is not
// buying an agent anything over grep.
//
// ⛔ THE SPINE IS NOT OPTIONAL. An index alone leaves caller sets HEURISTIC-ONLY. The tree-sitter resolver emits the bare target `render` with no receiver, so
// the method call cannot be attributed by name and lands on an External stub. Attribution comes
// from the LSP layer, so this test collects it.
//
// ⛔ AND THE FIXTURE'S MANIFEST IS LOAD-BEARING. Without package.json/tsconfig.json tsserver
// resolves nothing across files: 0 CALLS edges instead of 10. See FIXTURE-NOTES.md. A previous
// conclusion that attribution was "structurally unavailable" came from measuring the
// manifest-less fixture.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureFresh } from '../../mcp/stdio/freshness/orchestrator.js';
import { openDb } from '../../mcp/stdio/storage/db.js';
import { collect } from '../helpers/collect.js';

const FIXTURE = fileURLToPath(new URL('../fixtures/identity-callers-js', import.meta.url));

let repoRoot;
let collected;

beforeAll(async () => {
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-m1-'));
  fs.cpSync(FIXTURE, repoRoot, { recursive: true });
  const git = (...a) => execFileSync('git', a, { cwd: repoRoot, stdio: 'ignore' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  git('add', '.'); git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'i');
  await ensureFresh({ repoRoot });
  collected = await collect({ repoRoot, language: 'typescript', scope: 'all' });
}, 300000);

afterAll(() => { try { fs.rmSync(repoRoot, { recursive: true, force: true }); } catch { /* handle */ } });

/** Who calls each `render`, by its full name: what the links in the graph say. */
const callerSets = () => {
  const db = openDb(path.join(repoRoot, '.aify-graph', 'graph.sqlite'));
  try {
    const sets = {};
    for (const { target, caller } of db.all(`SELECT DISTINCT json_extract(t.extra, '$.qname') AS target, f.label AS caller
      FROM edges e JOIN nodes t ON t.id = e.to_id JOIN nodes f ON f.id = e.from_id
      WHERE e.relation = 'CALLS' AND e.provenance = 'LSP_VERIFIED' AND t.label = 'render' ORDER BY 1, 2`)) (sets[target] ??= []).push(caller);
    return sets;
  } finally { db.close(); }
};

describe('M1 — caller sets for same-named symbols do not merge', () => {
  // ⛔ THIS ASSERTION MUST COME FIRST. Without it, "the sets did not merge" would also pass when
  // the collection produced nothing at all — two EMPTY sets trivially do not merge. That vacuous
  // pass is exactly what a manifest-less fixture produces, and it read as a working guard.
  it('POSITIVE CONTROL: the LSP import created caller edges', () => {
    expect(collected?.status, 'collection must succeed').toBe('ok');
    expect(collected?.imported?.recordsImported ?? 0,
      'records must be imported, or every absence below is about the collection').toBeGreaterThan(0);
    expect(collected?.imported?.edgesCreated ?? 0,
      'CALLS edges must exist, or a disjoint result below is vacuous').toBeGreaterThan(0);
  });

  it('★ each caller is linked to its own class only', () => {
    expect(callerSets()).toEqual({ 'src.alpha.Widget.render': ['alphaCaller'], 'src.beta.Widget.render': ['betaCaller'] });
  });
});
