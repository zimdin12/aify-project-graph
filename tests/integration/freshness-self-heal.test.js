import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ensureFresh } from '../../mcp/stdio/freshness/orchestrator.js';
import { openExistingDb } from '../../mcp/stdio/storage/db.js';

function git(cwd, ...args) { execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' }); }
function hasSymbol(repo, label) {
  const db = openExistingDb(join(repo, '.aify-graph', 'graph.sqlite'));
  try {
    return db.all(`SELECT label FROM nodes WHERE label = $l`, { l: label }).length > 0;
  } finally { db.close(); }
}

// Once HEAD has moved to a commit with a new symbol, the next ensureFresh finds it, so a graph that was behind stops
// answering with nothing.
describe('a refresh after HEAD moved', () => {
  let repo;
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'apg-fresh-'));
    git(repo, 'init'); git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 't');
    writeFileSync(join(repo, 'a.js'), 'export function oldSym(){return 1;}\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'first');
  });
  afterEach(() => { try { rmSync(repo, { recursive: true, force: true }); } catch {} });

  it('indexes a newly-committed symbol after HEAD advances (stale → fresh)', async () => {
    await ensureFresh({ repoRoot: repo });
    expect(hasSymbol(repo, 'oldSym')).toBe(true);
    expect(hasSymbol(repo, 'brandNewSym')).toBe(false); // not yet committed/indexed

    writeFileSync(join(repo, 'b.js'), 'export function brandNewSym(){return 2;}\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'second');
    await ensureFresh({ repoRoot: repo });
    expect(hasSymbol(repo, 'brandNewSym')).toBe(true);
  });
});
