// The manifest says which commit the graph describes. When the database does not hold that graph, a refresh must read
// everything again: AGENTS.md tells people to delete graph.sqlite and index, and that gave an empty graph.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
const { openDb } = await import('../../../mcp/stdio/storage/db.js');

let repo;
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const at = (name) => join(repo, '.aify-graph', name);
const generation = () => JSON.parse(readFileSync(at('manifest.json'), 'utf8')).generation;
const commit = (name, text) => { writeFileSync(join(repo, name), text); git('add', '-A'); git('commit', '-qm', name); };
const remove = (...names) => names.forEach((name) => rmSync(at(name), { force: true }));

function functions() {
  const db = openDb(at('graph.sqlite'));
  try { return db.all("SELECT label FROM nodes WHERE type = 'Function' ORDER BY label").map((n) => n.label); } finally { db.close(); }
}

beforeEach(async () => {
  repo = mkdtempSync(join(tmpdir(), 'apg-missing-graph-'));
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  writeFileSync(join(repo, '.gitignore'), '.aify-graph/\n');
  commit('a.js', 'export function first() { return 1; }\n');
  await ensureFresh({ repoRoot: repo });
  expect(functions()).toEqual(['first']);
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('a refresh whose graph is not in the database', () => {
  it('leaves a graph that is there alone (control)', async () => {
    const before = generation();
    await ensureFresh({ repoRoot: repo });
    expect(generation()).toBe(before);
  });

  it.each([
    ['the database and its journal files', ['graph.sqlite', 'graph.sqlite-wal', 'graph.sqlite-shm']],
    ['the database alone', ['graph.sqlite']],
  ])('builds it again after somebody deleted %s', async (_, names) => {
    remove(...names);
    await ensureFresh({ repoRoot: repo });
    expect(functions()).toEqual(['first']);
  });

  it('builds it again when an older database was put back', async () => {
    copyFileSync(at('graph.sqlite'), join(repo, '.aify-graph', 'older'));
    commit('b.js', 'export function second() { return 2; }\n');
    await ensureFresh({ repoRoot: repo });
    remove('graph.sqlite-wal', 'graph.sqlite-shm');
    copyFileSync(join(repo, '.aify-graph', 'older'), at('graph.sqlite'));
    expect(functions(), 'the older graph is what is there').toEqual(['first']);
    await ensureFresh({ repoRoot: repo });
    expect(functions()).toEqual(['first', 'second']);
  });
});
