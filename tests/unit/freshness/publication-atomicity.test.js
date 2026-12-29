// ONE COMMIT PUBLISHES THE GRAPH AND EVERYTHING THAT DESCRIBES IT.
//
// ⛔ THE DEFECT THIS CLOSES. A rebuild used to promote its state in three separate events: COMMIT the
// database, WRITE the sidecars best-effort, WRITE the manifest `ok`. A failure between any two left
// an artifact describing a graph that did not exist. Reviewer executed both halves:
//
//   - dirty-edge sidecar forced to fail -> manifest read `status: ok` at a NEW commit while the full
//     ref set was unavailable, and readDirtyEdgesSidecar returns [] for a corrupt file (only ENOENT
//     gives null) -> the next incremental run silently dropped every unresolved ref.
//
// Generation-binding those files would DETECT the mismatch after the fact. Writing them inside the
// same BEGIN IMMEDIATE makes it unconstructible: they roll back with the graph, and there is no
// separate promotion event for a failure to land between.
//
// ⭐ WHAT MAKES THIS TEST NON-VACUOUS. Rollback assertions are the easiest kind to fake — a test
// that never wrote anything in the first place "proves" the old state survived. So every rollback
// case here runs against a graph seeded by a REAL first rebuild, asserts the OLD values are still
// present BY VALUE rather than merely non-empty, and is paired with a positive control in the same
// describe proving the commit path still reaches the new values.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../../mcp/stdio/storage/db.js';
import { readGraphGeneration } from '../../../mcp/stdio/storage/publication-schema.js';

const getHeadCommit = vi.fn();
const getDirtyFiles = vi.fn();
const getDirtyFileEntries = vi.fn();
const getChangedFiles = vi.fn();
const withWriteLock = vi.fn();

vi.mock('../../../mcp/stdio/freshness/git.js', () => ({
  getHeadCommit, getDirtyFileEntries, getDirtyFiles, getChangedFiles,
}));
vi.mock('../../../mcp/stdio/freshness/lock.js', () => ({ withWriteLock }));

// The generation bump is the LAST write before COMMIT, so making it throw exercises the window
// where the graph is fully built and nothing has been published yet — the exact moment the old
// three-event ordering could leave an artifact ahead of the database.
const bumpSpy = vi.fn();
vi.mock('../../../mcp/stdio/storage/publication-schema.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, bumpGraphGeneration: (...args) => (bumpSpy.getMockImplementation()
    ? bumpSpy(...args)
    : real.bumpGraphGeneration(...args)) };
});

// Failure AT the commit, which is a different window from failure before it. The rollback tests
// above induce a throw while the transaction is still open; this induces one at the moment of
// publication, which is the only window in which a manifest written too early becomes visible.
const commitSpy = vi.fn();
vi.mock('../../../mcp/stdio/storage/rebuild-transaction.js', async (importOriginal) => {
  const real = await importOriginal();
  class SpyingRebuildTransaction extends real.RebuildTransaction {
    commit() {
      if (commitSpy.getMockImplementation()) return commitSpy();
      return super.commit();
    }
  }
  return { ...real, RebuildTransaction: SpyingRebuildTransaction };
});

const GRAPH = (repoRoot) => join(repoRoot, '.aify-graph', 'graph.sqlite');
const MANIFEST = (repoRoot) => join(repoRoot, '.aify-graph', 'manifest.json');

function readPublished(repoRoot) {
  const db = openDb(GRAPH(repoRoot));
  try {
    return {
      generation: readGraphGeneration(db),
      unresolved: db.all('SELECT unresolved_count AS n FROM graph_generation')[0].n,
      functions: db.all("SELECT label FROM nodes WHERE type = 'Function'").map((r) => r.label).sort(),
    };
  } finally { db.close(); }
}

describe('the graph and everything describing it are published by ONE commit', () => {
  let repoRoot;

  beforeEach(async () => {
    vi.resetModules();
    bumpSpy.mockReset();
    commitSpy.mockReset();
    repoRoot = await mkdtemp(join(tmpdir(), 'apg-publication-'));
    await mkdir(join(repoRoot, 'src'), { recursive: true });
    for (const fn of [getHeadCommit, getDirtyFileEntries, getDirtyFiles, getChangedFiles, withWriteLock]) {
      fn.mockReset();
    }
    withWriteLock.mockImplementation(async (_r, fn) => fn());
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);
  });

  afterEach(async () => { await rm(repoRoot, { recursive: true, force: true }); });

  const seed = async () => {
    // An import that finds no file, so the count that is published with the graph is not 0.
    await writeFile(join(repoRoot, 'src', 'a.js'),
      "import { gone } from './missing.js';\nexport function alpha() { return gone(); }\n");
    getHeadCommit.mockResolvedValue('head-1');
    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot });
    return readPublished(repoRoot);
  };

  it('POSITIVE CONTROL: a successful rebuild publishes a count and a generation', async () => {
    const first = await seed();
    expect(first.generation, 'a committed graph is generation 1, never legacy null').toBe(1);
    expect(first.unresolved, 'the fixture must actually produce an unresolved ref').toBeGreaterThan(0);
    expect(first.functions).toContain('alpha');

    const manifest = JSON.parse(await readFile(MANIFEST(repoRoot), 'utf8'));
    expect(manifest.generation, 'the manifest names the generation that committed').toBe(1);
    expect(manifest.status).toBe('ok');
  });

  it('a second rebuild advances the generation and replaces the count', async () => {
    const first = await seed();
    await writeFile(join(repoRoot, 'src', 'a.js'),
      "import { other } from './absent.js';\nimport { more } from './absent-too.js';\nexport function beta() { return other(more()); }\n");
    getHeadCommit.mockResolvedValue('head-2');
    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot, force: true });

    const after = readPublished(repoRoot);
    expect(after.generation).toBe(2);
    expect(after.functions).toContain('beta');
    expect(after.unresolved).toBeGreaterThan(first.unresolved);
    const manifest = JSON.parse(await readFile(MANIFEST(repoRoot), 'utf8'));
    expect(manifest.generation).toBe(2);
  });

  it('⛔ ROLLBACK: a failure before COMMIT leaves the OLD count, generation AND graph intact', async () => {
    const before = await seed();

    // Rewrite the source so a SUCCESSFUL rebuild would visibly change all three.
    await writeFile(join(repoRoot, 'src', 'a.js'),
      "import { other } from './absent.js';\nimport { more } from './absent-too.js';\nexport function beta() { return other(more()); }\n");
    getHeadCommit.mockResolvedValue('head-2');
    bumpSpy.mockImplementation(() => { throw new Error('induced failure before commit'); });

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await expect(ensureFresh({ repoRoot, force: true })).rejects.toThrow(/induced failure/);

    // ⭐ BY VALUE, NOT BY NON-EMPTINESS. "still has rows" would pass even if the rollback had
    // written the NEW rows, which is the failure this is actually guarding against.
    const after = readPublished(repoRoot);
    expect(after.generation, 'the generation must not advance on a rolled-back rebuild').toBe(before.generation);
    expect(after.unresolved).toBe(before.unresolved);
    expect(after.functions).toContain('alpha');
    expect(after.functions).not.toContain('beta');
  });

  it('⛔ ROLLBACK: the manifest is not advanced past a rebuild that never committed', async () => {
    await seed();
    await writeFile(join(repoRoot, 'src', 'a.js'),
      "import { other } from './absent.js';\nexport function beta() { return other(); }\n");
    getHeadCommit.mockResolvedValue('head-2');
    bumpSpy.mockImplementation(() => { throw new Error('induced failure before commit'); });

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await expect(ensureFresh({ repoRoot, force: true })).rejects.toThrow();

    // The manifest is written AFTER the commit, so a rebuild that never committed must not have
    // moved it. This is the artifact-ahead-of-the-database case, stated as an assertion.
    const manifest = JSON.parse(await readFile(MANIFEST(repoRoot), 'utf8'));
    expect(manifest.commit, 'the manifest names a graph that never committed').toBe('head-1');
    expect(manifest.generation).toBe(1);
  });

  it('⛔ a failure AT the commit leaves no manifest describing the graph it would have published', async () => {
    // ⭐ THE ORDERING TEST. Everything else here fails BEFORE the commit, where the manifest write
    // is unreachable either way — so none of it could tell a correct ordering from the original
    // three-event one. A mutant that moved writeManifest above rebuildTxn.commit() survived the
    // whole file until this existed, which is exactly the defect the unit was built to remove:
    // an artifact published ahead of the database.
    const before = await seed();
    await writeFile(join(repoRoot, 'src', 'a.js'),
      "import { other } from './absent.js';\nexport function beta() { return other(); }\n");
    getHeadCommit.mockResolvedValue('head-2');
    commitSpy.mockImplementation(() => { throw new Error('induced failure AT commit'); });

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await expect(ensureFresh({ repoRoot, force: true })).rejects.toThrow(/induced failure AT commit/);

    const manifest = JSON.parse(await readFile(MANIFEST(repoRoot), 'utf8'));
    expect(manifest.commit, 'a manifest naming head-2 would describe a graph that never committed')
      .toBe('head-1');
    expect(manifest.generation).toBe(before.generation);
  });

  it('the manifest generation and the database generation agree after a successful rebuild', async () => {
    await seed();
    const manifest = JSON.parse(await readFile(MANIFEST(repoRoot), 'utf8'));
    // ⭐ THE WHOLE UNIT COLLAPSES TO THIS ONE COMPARISON. Three file formats needing their own
    // generation contract became one integer against one integer.
    expect(manifest.generation).toBe(readPublished(repoRoot).generation);
  });
});
