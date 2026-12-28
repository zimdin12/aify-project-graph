// When the line that says how far a result can be trusted can't be built, the answer says that instead of leaving it out:
// a list without it reads as complete. The fault is induced; how often it happens is not measured.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, cpSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
let threw = 0;

vi.mock('../../../mcp/stdio/query/lsp-evidence.js', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    buildTrustLine: async () => { threw += 1; throw new Error('induced: results banner failed'); },
  };
});

let repo;
let healthyText = '';

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'apg-banner-fail-'));
  cpSync(join(ROOT, 'tests/fixtures/identity-hostile'), repo, { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: 'pipe' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  git('add', '-A'); git('commit', '-qm', 'init');
  const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
  await ensureFresh({ repoRoot: repo });

  // A SECOND commit, so there is a real range to explain.
  const base = execFileSync('git', ['-C', repo, 'show', 'HEAD:src/shapes.cpp'], { encoding: 'utf8' });
  writeFileSync(join(repo, 'src', 'shapes.cpp'), `${base}\nint added_fn() { return helper(2); }\n`);
  git('add', '-A'); git('commit', '-qm', 'second');
  await ensureFresh({ repoRoot: repo });

  // The un-faulted banner, obtained with the REAL builder, so "no TRUST" under fault can be told
  // apart from "this fixture never had one".
  const real = await vi.importActual('../../../mcp/stdio/query/lsp-evidence.js');
  const { openExistingDb } = await import('../../../mcp/stdio/storage/db.js');
  const db = openExistingDb(join(repo, '.aify-graph', 'graph.sqlite'));
  try {
    healthyText = String(await real.buildTrustLine({ edges: [], db, repoRoot: repo }));
  } finally { db.close?.(); }
}, 180_000);

afterAll(() => { if (repo) rmSync(repo, { recursive: true, force: true }); });

describe('a result whose trust banner failed to build', () => {
  it('POSITIVE CONTROL: the real banner carries a trust statement at all', () => {
    // If the un-faulted banner said nothing about trust, its absence under fault would mean nothing.
    expect(healthyText.length, 'the real builder produced nothing — the comparison is vacuous')
      .toBeGreaterThan(0);
    expect(healthyText).toMatch(/TRUST/i);
  });

  it('★★★ the diff overlay carries the disclosure in its trust field', async () => {
    threw = 0;
    const { graphExplainDiff } = await import('../../../mcp/stdio/query/verbs/explain_diff.js');
    const result = await graphExplainDiff({ repoRoot: repo, range: 'HEAD~1..HEAD' });
    expect(threw, 'the fault did not fire on this path').toBeGreaterThan(0);
    expect(result, 'explain_diff stopped answering').toBeTypeOf('object');
    expect(String(result.trust), 'the trust FIELD must carry the disclosure, not null')
      .toMatch(/TRUST: UNAVAILABLE/);
  }, 120_000);
});
