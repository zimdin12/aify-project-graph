import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../../mcp/stdio/storage/db.js';

const getHeadCommit = vi.fn();
const getDirtyFiles = vi.fn();
const getDirtyFileEntries = vi.fn();
const getChangedFiles = vi.fn();
const withWriteLock = vi.fn();

vi.mock('../../../mcp/stdio/freshness/git.js', () => ({
  getHeadCommit,
  getDirtyFileEntries,
  getDirtyFiles,
  getChangedFiles,
  getChangedFilesSync: () => ['src/changed.cpp'],
  getUncommittedTrackedSync: () => [],
}));

vi.mock('../../../mcp/stdio/freshness/lock.js', () => ({
  withWriteLock,
}));

describe('freshness orchestrator', () => {
  let repoRoot;

  beforeEach(async () => {
    vi.resetModules();
    repoRoot = await mkdtemp(join(tmpdir(), 'apg-orchestrator-'));
    await mkdir(join(repoRoot, 'src'), { recursive: true });

    getHeadCommit.mockReset();
    getDirtyFileEntries.mockReset();
    getDirtyFiles.mockReset();
    getChangedFiles.mockReset();
    withWriteLock.mockReset();
    withWriteLock.mockImplementation(async (_repoRoot, fn) => fn());
    getDirtyFileEntries.mockImplementation(async () =>
      (getDirtyFiles.getMockImplementation()
        ? (await getDirtyFiles())?.map((path) => ({ path, status: ' M', untracked: false })) ?? []
        : []));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('does a full rebuild when the manifest is missing', async () => {
    await writeFile(join(repoRoot, 'README.md'), '# Repo\nSummary\n');
    await writeFile(join(repoRoot, 'src', 'helper.py'), 'def helper():\n    return 1\n');
    await writeFile(join(repoRoot, 'src', 'run.py'), 'from helper import helper\n\ndef run():\n    helper()\n');

    getHeadCommit.mockResolvedValue('head-1');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    const result = await ensureFresh({ repoRoot });

    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const nodes = db.all('SELECT type, label, file_path FROM nodes');
      const edges = db.all('SELECT relation, source_file FROM edges');

      expect(result.indexed).toBe(true);
      expect(result.commit).toBe('head-1');
      expect(nodes).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'Function', label: 'helper', file_path: 'src/helper.py' }),
        expect.objectContaining({ type: 'Function', label: 'run', file_path: 'src/run.py' }),
      ]));
      expect(edges).toEqual(expect.arrayContaining([
        expect.objectContaining({ relation: 'CALLS', source_file: 'src/run.py' }),
      ]));
    } finally {
      db.close();
    }

    const manifest = JSON.parse(await readFile(join(repoRoot, '.aify-graph', 'manifest.json'), 'utf8'));
    expect(manifest.commit).toBe('head-1');
    expect(manifest.nodes).toBeGreaterThan(0);
    expect(manifest.edges).toBeGreaterThan(0);
    expect(manifest.dirtyEdges).toEqual([]);
    expect(manifest.trustDirtyEdgeCount).toBe(0);
  });

  it('forces a full rebuild when the manifest extractor version is stale', async () => {
    // Audit 2026-06-12 (graphify 8401c50): an otherwise-fresh graph (status ok,
    // commit == HEAD, schema current) built by an OLDER extractor version must
    // be rebuilt so shipped extractor fixes reach unchanged files — previously
    // this was a silent noop until a manual force=true.
    await writeFile(join(repoRoot, 'src', 'helper.py'), 'def helper():\n    return 1\n');
    await mkdir(join(repoRoot, '.aify-graph'), { recursive: true });
    const seed = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    seed.close();
    await writeFile(join(repoRoot, '.aify-graph', 'manifest.json'), JSON.stringify({
      commit: 'head-stale-extractor', indexedAt: '2026-04-23T00:00:00.000Z',
      nodes: 0, edges: 0, schemaVersion: 4,
      extractorVersion: '0.0.1', parserBundleVersion: '2026.04.16',
      status: 'ok', dirtyFiles: [], dirtyEdges: [], dirtyEdgeCount: 0, trustDirtyEdgeCount: 0,
    }));

    getHeadCommit.mockResolvedValue('head-stale-extractor');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh, EXTRACTOR_VERSION, PARSER_BUNDLE_VERSION } =
      await import('../../../mcp/stdio/freshness/orchestrator.js');
    const result = await ensureFresh({ repoRoot });
    expect(result.indexed).toBe(true);

    // A noop (no version check) would leave the DB empty since no files are
    // dirty/changed. A full rebuild re-extracts the whole repo → helper present.
    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const fns = db.all("SELECT label FROM nodes WHERE type = 'Function'").map((r) => r.label);
      expect(fns).toContain('helper');
    } finally {
      db.close();
    }
    // ⚠ THIS USED TO PIN THE LITERAL '0.2.3', which proved only that I had copied the constant
    // correctly — it went red on a routine version bump while the behaviour it names was intact,
    // and it would have gone GREEN if the orchestrator had stopped refreshing the manifest at all
    // as long as the number matched. The property is that the STALE value was replaced with the
    // CURRENT one, so both halves are asserted, and the first does not depend on the constant.
    const manifest = JSON.parse(await readFile(join(repoRoot, '.aify-graph', 'manifest.json'), 'utf8'));
    expect(manifest.extractorVersion, 'the stale seeded version must not survive').not.toBe('0.0.1');
    expect(manifest.extractorVersion).toBe(EXTRACTOR_VERSION);
    expect(manifest.parserBundleVersion).toBe(PARSER_BUNDLE_VERSION);
  });

  it('★★★ forces a full rebuild when the manifest versions are HIGHER than ours, not just lower', async () => {
    // THE MIRROR OF THE TEST ABOVE, AND THE ONE THAT PROVES THE PROPERTY RATHER THAN THE HABIT.
    // Freshness here is EQUALITY: a difference in EITHER direction rebuilds. The stale-version test
    // passes just as happily against `(manifest.schemaVersion ?? 1) >= SCHEMA_VERSION`, which reads as
    // a reasonable optimisation and silently makes the index QUIET whenever the stored value can be
    // higher — a graph written by a newer build, a restored backup, a checkout backwards. A quiet index
    // keeps answering and stops learning, so nothing is observably wrong.
    //
    // aify-dashboard shipped exactly that shape on 2026-09-26: `revision <= known` against a counter
    // that resets on restart, connection chip reading live, refetch returning 200, every update ignored.
    // The dashboard maintainer asked whether apg had it; this is the test that answers, rather than a grep.
    await writeFile(join(repoRoot, 'src', 'helper.py'), 'def helper():\n    return 1\n');
    await mkdir(join(repoRoot, '.aify-graph'), { recursive: true });
    const seed = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    seed.close();
    // Everything else says FRESH: commit equals HEAD, status ok, nothing dirty. The versions are the
    // only difference, and they are ahead of ours rather than behind.
    await writeFile(join(repoRoot, '.aify-graph', 'manifest.json'), JSON.stringify({
      commit: 'head-future-versions', indexedAt: '2099-01-01T00:00:00.000Z',
      nodes: 0, edges: 0, schemaVersion: 9999,
      extractorVersion: '9999.0.0', parserBundleVersion: '9999.99.99',
      status: 'ok', dirtyFiles: [], dirtyEdges: [], dirtyEdgeCount: 0, trustDirtyEdgeCount: 0,
    }));

    getHeadCommit.mockResolvedValue('head-future-versions');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh, EXTRACTOR_VERSION, PARSER_BUNDLE_VERSION } =
      await import('../../../mcp/stdio/freshness/orchestrator.js');
    const result = await ensureFresh({ repoRoot });
    expect(result.indexed).toBe(true);

    // The discriminator, same as the stale case: no files are dirty or changed, so an ordering test
    // that decided "already at or past, nothing to do" would leave the seeded EMPTY db empty. A real
    // rebuild re-extracts the repo, so `helper` exists.
    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const fns = db.all("SELECT label FROM nodes WHERE type = 'Function'").map((r) => r.label);
      expect(fns, 'a HIGHER stored version was treated as "no work needed" — the index went quiet')
        .toContain('helper');
    } finally {
      db.close();
    }
    // And the future values must not survive, in both directions of the same property: the manifest
    // now carries OUR versions, not the ones it was seeded with.
    const manifest = JSON.parse(await readFile(join(repoRoot, '.aify-graph', 'manifest.json'), 'utf8'));
    expect(manifest.extractorVersion, 'the future seeded version survived').not.toBe('9999.0.0');
    expect(manifest.extractorVersion).toBe(EXTRACTOR_VERSION);
    expect(manifest.parserBundleVersion).toBe(PARSER_BUNDLE_VERSION);
    expect(manifest.schemaVersion, 'the future schema version survived').not.toBe(9999);
  });

  it('ignores build-prefixed scratch trees during a full rebuild', async () => {
    await mkdir(join(repoRoot, 'build-linux-techlead', 'generated'), { recursive: true });
    await writeFile(join(repoRoot, 'src', 'main.py'), 'def main():\n    return 1\n');
    await writeFile(join(repoRoot, 'build-linux-techlead', 'generated', 'scratch.py'), 'def scratch():\n    return 2\n');

    getHeadCommit.mockResolvedValue('head-ignore-build');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot });

    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const ignoredNodes = db.all(`
        SELECT file_path
        FROM nodes
        WHERE file_path LIKE 'build-linux-techlead/%'
      `);

      expect(ignoredNodes).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('honors path-pattern .aifyignore entries during a full rebuild', async () => {
    await mkdir(join(repoRoot, 'generated', 'cmake'), { recursive: true });
    await writeFile(join(repoRoot, '.aifyignore'), 'generated/**\n');
    await writeFile(join(repoRoot, 'src', 'main.py'), 'def main():\n    return 1\n');
    await writeFile(join(repoRoot, 'generated', 'cmake', 'scratch.py'), 'def scratch():\n    return 2\n');

    getHeadCommit.mockResolvedValue('head-ignore-pattern');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot });

    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const ignoredNodes = db.all(`
        SELECT file_path
        FROM nodes
        WHERE file_path LIKE 'generated/%'
      `);

      expect(ignoredNodes).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('keeps real source files whose basenames start with target_/build_ prefixes', async () => {
    await writeFile(join(repoRoot, 'src', 'target_rollup.js'), 'export function expandClassRollupTargets() {\n  return 1;\n}\n');
    await writeFile(join(repoRoot, 'src', 'build_report.js'), 'export function buildReport() {\n  return 2;\n}\n');

    getHeadCommit.mockResolvedValue('head-prefixed-files');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot, force: true });

    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const fileNodes = db.all(`
        SELECT file_path, type, label
        FROM nodes
        WHERE file_path IN ('src/target_rollup.js', 'src/build_report.js')
        ORDER BY file_path, type
      `);
      const functionNodes = db.all(`
        SELECT label, file_path, type
        FROM nodes
        WHERE label IN ('expandClassRollupTargets', 'buildReport')
        ORDER BY label
      `);

      expect(fileNodes).toEqual(expect.arrayContaining([
        expect.objectContaining({ file_path: 'src/target_rollup.js', type: 'File', label: 'target_rollup.js' }),
        expect.objectContaining({ file_path: 'src/build_report.js', type: 'File', label: 'build_report.js' }),
      ]));
      expect(functionNodes).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: 'expandClassRollupTargets', file_path: 'src/target_rollup.js', type: 'Function' }),
        expect.objectContaining({ label: 'buildReport', file_path: 'src/build_report.js', type: 'Function' }),
      ]));
    } finally {
      db.close();
    }
  });

  it('preserves framework Route nodes while reindexing the backing route file', async () => {
    const fixtureRoot = join(process.cwd(), 'tests', 'fixtures', 'ingest', 'tiny-laravel-middleware');
    await mkdir(join(repoRoot, 'app', 'Http', 'Controllers'), { recursive: true });
    await mkdir(join(repoRoot, 'app', 'Http', 'Middleware'), { recursive: true });
    await mkdir(join(repoRoot, 'routes'), { recursive: true });
    await copyFile(join(fixtureRoot, 'composer.json'), join(repoRoot, 'composer.json'));
    await copyFile(join(fixtureRoot, 'app', 'Http', 'Kernel.php'), join(repoRoot, 'app', 'Http', 'Kernel.php'));
    await copyFile(join(fixtureRoot, 'app', 'Http', 'Controllers', 'ProfileController.php'), join(repoRoot, 'app', 'Http', 'Controllers', 'ProfileController.php'));
    await copyFile(join(fixtureRoot, 'app', 'Http', 'Middleware', 'RequireToken.php'), join(repoRoot, 'app', 'Http', 'Middleware', 'RequireToken.php'));
    await copyFile(join(fixtureRoot, 'app', 'Http', 'Middleware', 'ThrottleNonIntrusive.php'), join(repoRoot, 'app', 'Http', 'Middleware', 'ThrottleNonIntrusive.php'));
    await copyFile(join(fixtureRoot, 'routes', 'api.php'), join(repoRoot, 'routes', 'api.php'));

    getHeadCommit.mockResolvedValue('head-laravel');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot });

    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const route = db.get(`
        SELECT id, type, label, file_path
        FROM nodes
        WHERE type = 'Route' AND label = 'GET /profile'
      `);
      const executionEdges = db.get(`
        SELECT COUNT(*) AS count
        FROM edges
        WHERE relation IN ('INVOKES', 'PASSES_THROUGH')
      `);
      const orphanedFrom = db.get(`
        SELECT COUNT(*) AS count
        FROM edges e
        WHERE e.relation IN ('INVOKES', 'PASSES_THROUGH')
          AND NOT EXISTS (SELECT 1 FROM nodes WHERE id = e.from_id)
      `);
      const chain = db.all(`
        SELECT f.label AS from_label, f.file_path AS from_file, e.relation, t.label AS to_label, t.file_path AS to_file
        FROM edges e
        JOIN nodes f ON f.id = e.from_id
        JOIN nodes t ON t.id = e.to_id
        WHERE e.relation IN ('INVOKES', 'PASSES_THROUGH')
          AND (
            f.label = 'GET /profile'
            OR f.label = 'handle'
            OR t.label = 'show'
          )
        ORDER BY
          CASE e.relation WHEN 'PASSES_THROUGH' THEN 0 ELSE 1 END,
          f.label,
          t.label
      `);

      expect(route).toEqual(expect.objectContaining({
        type: 'Route',
        label: 'GET /profile',
        file_path: 'routes/api.php',
      }));
      expect(executionEdges.count).toBeGreaterThan(0);
      expect(orphanedFrom.count).toBe(0);
      expect(chain).toEqual(expect.arrayContaining([
        expect.objectContaining({ from_label: 'GET /profile', from_file: 'routes/api.php', relation: 'PASSES_THROUGH', to_label: 'handle', to_file: 'app/Http/Middleware/RequireToken.php' }),
        expect.objectContaining({ from_label: 'handle', from_file: 'app/Http/Middleware/RequireToken.php', relation: 'PASSES_THROUGH', to_label: 'handle', to_file: 'app/Http/Middleware/ThrottleNonIntrusive.php' }),
        expect.objectContaining({ from_label: 'handle', from_file: 'app/Http/Middleware/ThrottleNonIntrusive.php', relation: 'PASSES_THROUGH', to_label: 'show', to_file: 'app/Http/Controllers/ProfileController.php' }),
      ]));
    } finally {
      db.close();
    }
  });

  it('reindexes dependent caller files when a target file changes', async () => {
    await writeFile(join(repoRoot, 'src', 'helper.py'), 'def helper():\n    return 1\n');
    await writeFile(join(repoRoot, 'src', 'run.py'), 'from helper import helper\n\ndef run():\n    helper()\n');

    getHeadCommit.mockResolvedValue('head-1');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot });

    await writeFile(join(repoRoot, 'src', 'helper.py'), 'def new_helper():\n    return 1\n');
    getHeadCommit.mockResolvedValue('head-1');
    getDirtyFileEntries.mockResolvedValue([{ path: 'src/helper.py', status: ' M', untracked: false }]);
    getDirtyFiles.mockResolvedValue(['src/helper.py']);
    getChangedFiles.mockResolvedValue([]);

    const result = await ensureFresh({ repoRoot });
    expect(result.dirtyEdgeCount).toBe(0);

    const manifest = JSON.parse(await readFile(join(repoRoot, '.aify-graph', 'manifest.json'), 'utf8'));
    expect(manifest.dirtyEdges).toEqual([]);

    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const external = db.get(`
        SELECT type, label
        FROM nodes
        WHERE type = 'External' AND label = 'helper'
      `);
      const call = db.get(`
        SELECT relation
        FROM edges
        WHERE source_file = 'src/run.py'
          AND relation = 'CALLS'
          AND to_id = (SELECT id FROM nodes WHERE type = 'External' AND label = 'helper')
      `);

      expect(external).toEqual(expect.objectContaining({ type: 'External', label: 'helper' }));
      expect(call).toEqual(expect.objectContaining({ relation: 'CALLS' }));
    } finally {
      db.close();
    }
  });

  it('skips incremental reindex work for brand-new untracked files not yet in the graph', async () => {
    await writeFile(join(repoRoot, 'src', 'main.py'), 'def main():\n    return 1\n');

    getHeadCommit.mockResolvedValue('head-1');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot });

    await writeFile(join(repoRoot, 'src', 'new_helper.py'), 'def helper():\n    return 2\n');
    getHeadCommit.mockResolvedValue('head-1');
    getDirtyFileEntries.mockResolvedValue([{ path: 'src/new_helper.py', status: '??', untracked: true }]);
    getDirtyFiles.mockResolvedValue(['src/new_helper.py']);
    getChangedFiles.mockResolvedValue([]);

    const result = await ensureFresh({ repoRoot });
    expect(result.processedFiles).toEqual([]);
    expect(result.dirtyEdgeCount).toBe(0);

    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const newFileNode = db.get(`SELECT id FROM nodes WHERE file_path = 'src/new_helper.py' LIMIT 1`);
      expect(newFileNode).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('reads an edit to an untracked file the graph already holds, once', async () => {
    await writeFile(join(repoRoot, 'src', 'scratch.py'), 'def scratch():\n    return 1\n');

    getHeadCommit.mockResolvedValue('head-1');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot });

    await writeFile(join(repoRoot, 'src', 'scratch.py'), 'def scratch():\n    return 2\n');
    getHeadCommit.mockResolvedValue('head-1');
    getDirtyFileEntries.mockResolvedValue([{ path: 'src/scratch.py', status: '??', untracked: true }]);
    getDirtyFiles.mockResolvedValue(['src/scratch.py']);
    getChangedFiles.mockResolvedValue([]);

    expect((await ensureFresh({ repoRoot })).processedFiles).toEqual(['src/scratch.py']);
    expect((await ensureFresh({ repoRoot })).processedFiles).toEqual([]);

    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const node = db.get(`SELECT label FROM nodes WHERE file_path = 'src/scratch.py' LIMIT 1`);
      expect(node).toEqual(expect.objectContaining({ label: 'scratch.py' }));
    } finally {
      db.close();
    }
  });

  it('keeps previously committed chunks when a later file write fails', async () => {
    for (let i = 0; i <= 500; i += 1) {
      const name = `file-${String(i).padStart(3, '0')}.py`;
      await writeFile(join(repoRoot, 'src', name), `def fn_${i}():\n    return ${i}\n`);
    }

    getHeadCommit.mockResolvedValue('head-chunk');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const nodesModule = await import('../../../mcp/stdio/storage/nodes.js');
    const realUpsertNode = nodesModule.upsertNode;
    const seenFiles = new Set();
    const failedFiles = new Set();

    vi.spyOn(nodesModule, 'upsertNode').mockImplementation((db, node) => {
      if (node.file_path?.startsWith('src/file-')) {
        if (!seenFiles.has(node.file_path)) {
          seenFiles.add(node.file_path);
          if (seenFiles.size === 501 && !failedFiles.has(node.file_path)) {
            failedFiles.add(node.file_path);
            throw new Error('simulated write failure');
          }
        }
      }
      return realUpsertNode(db, node);
    });

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    const result = await ensureFresh({ repoRoot });

    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const committed = db.get(`
        SELECT COUNT(DISTINCT file_path) AS count
        FROM nodes
        WHERE file_path LIKE 'src/file-%'
      `).count;

      expect(committed).toBe(500);
      expect(result.nodes).toBeGreaterThan(0);
    } finally {
      db.close();
    }

    const manifest = JSON.parse(await readFile(join(repoRoot, '.aify-graph', 'manifest.json'), 'utf8'));
    expect(manifest.status).toBe('ok');
    expect(manifest.commit).toBe('head-chunk');
  });

  it('does not carry sidecar unresolved refs into a force rebuild', async () => {
    await writeFile(join(repoRoot, 'src', 'main.py'), 'def main():\n    return 1\n');
    await mkdir(join(repoRoot, '.aify-graph'), { recursive: true });
    await writeFile(join(repoRoot, '.aify-graph', 'manifest.json'), JSON.stringify({
      commit: 'old-head',
      indexedAt: '2026-04-21T00:00:00.000Z',
      nodes: 0,
      edges: 0,
      schemaVersion: 4,
      extractorVersion: '0.1.0',
      status: 'ok',
      dirtyFiles: [],
      dirtyEdges: [{ source_file: 'ghost.py', relation: 'CALLS', target: 'missing', extractor: 'python' }],
      dirtyEdgeCount: 1,
      trustDirtyEdgeCount: 1,
    }));
    await writeFile(join(repoRoot, '.aify-graph', 'dirty-edges.full.json'), JSON.stringify({
      dirtyEdges: [{ source_file: 'ghost.py', relation: 'CALLS', target: 'missing', extractor: 'python' }],
    }));

    getHeadCommit.mockResolvedValue('head-force');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    const result = await ensureFresh({ repoRoot, force: true });

    expect(result.dirtyEdgeCount).toBe(0);
    expect(result.trustDirtyEdgeCount).toBe(0);
    const manifest = JSON.parse(await readFile(join(repoRoot, '.aify-graph', 'manifest.json'), 'utf8'));
    expect(manifest.dirtyEdgeCount).toBe(0);
    expect(manifest.trustDirtyEdgeCount).toBe(0);
    expect(manifest.dirtyEdges).toEqual([]);
  });

  it('drops stale unresolved refs for reprocessed files and ignored scratch paths', async () => {
    await writeFile(join(repoRoot, 'src', 'run.py'), 'def run():\n    return 1\n');

    getHeadCommit.mockResolvedValue('head-a');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot });

    await writeFile(join(repoRoot, '.aify-graph', 'dirty-edges.full.json'), JSON.stringify({
      dirtyEdges: [
        { source_file: 'src/run.py', relation: 'CALLS', target: 'ghost', extractor: 'python' },
        { source_file: '.codex_tmp/task89batch/Ghost.cpp', relation: 'CALLS', target: 'ghost', extractor: 'cpp' },
      ],
    }));
    await writeFile(join(repoRoot, '.aify-graph', 'manifest.json'), JSON.stringify({
      commit: 'head-a',
      indexedAt: '2026-04-21T00:00:00.000Z',
      nodes: 1,
      edges: 1,
      schemaVersion: 4,
      extractorVersion: '0.1.0',
      status: 'ok',
      dirtyFiles: [],
      dirtyEdges: [],
      dirtyEdgeCount: 2,
      trustDirtyEdgeCount: 2,
    }));

    await writeFile(join(repoRoot, 'src', 'run.py'), 'def run_clean():\n    return 1\n');
    getHeadCommit.mockResolvedValue('head-b');
    getDirtyFileEntries.mockResolvedValue([{ path: 'src/run.py', status: ' M', untracked: false }]);
    getDirtyFiles.mockResolvedValue(['src/run.py']);
    getChangedFiles.mockResolvedValue([]);

    const result = await ensureFresh({ repoRoot });
    expect(result.dirtyEdgeCount).toBe(0);
    expect(result.trustDirtyEdgeCount).toBe(0);

    const manifest = JSON.parse(await readFile(join(repoRoot, '.aify-graph', 'manifest.json'), 'utf8'));
    expect(manifest.dirtyEdgeCount).toBe(0);
    expect(manifest.trustDirtyEdgeCount).toBe(0);
    expect(manifest.dirtyEdges).toEqual([]);
  });

  it('defers huge partial-resume work for read-like callers when requested', async () => {
    await writeFile(join(repoRoot, 'src', 'a.py'), 'def a():\n    return 1\n');
    await writeFile(join(repoRoot, 'src', 'b.py'), 'def b():\n    return 1\n');
    await writeFile(join(repoRoot, 'src', 'c.py'), 'def c():\n    return 1\n');
    await mkdir(join(repoRoot, '.aify-graph'), { recursive: true });

    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      db.run(
        `INSERT INTO nodes (id, type, label, file_path, start_line, end_line, language, confidence, structural_fp, dependency_fp, extra)
         VALUES ('f-a', 'File', 'a.py', 'src/a.py', 1, 0, 'python', 1.0, '', '', '{}')`,
      );
    } finally {
      db.close();
    }

    await writeFile(join(repoRoot, '.aify-graph', 'manifest.json'), JSON.stringify({
      commit: 'head-partial',
      indexedAt: '2026-04-23T00:00:00.000Z',
      nodes: 1,
      edges: 0,
      schemaVersion: 4,
      extractorVersion: '0.1.0',
      status: 'indexing',
      dirtyFiles: [],
      dirtyEdges: [],
      dirtyEdgeCount: 0,
      trustDirtyEdgeCount: 0,
    }));

    getHeadCommit.mockResolvedValue('head-partial');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    const result = await ensureFresh({
      repoRoot,
      allowLargePartialResume: false,
      partialResumeLimit: 1,
    });

    expect(result.partialResumeDeferred).toBe(true);
    expect(result.alreadyProcessedFiles).toBe(1);
    expect(result.pendingFiles).toBeNull();
    expect(result.processedFiles).toEqual([]);

    const manifest = JSON.parse(await readFile(join(repoRoot, '.aify-graph', 'manifest.json'), 'utf8'));
    expect(manifest.status).toBe('indexing');
  });

  // A — LSP-verified edges survive a TOOLING rebuild (extractor-version bump /
  // forced reindex) by re-synthesizing from the persisted clangd records, but
  // ONLY when the collection was captured at the current commit. Otherwise stale
  // evidence would be falsely re-stamped LSP_VERIFIED (trust-contract violation).
  async function indexThenCollect(commitAtCollect) {
    await writeFile(join(repoRoot, 'src', 'foo.cpp'),
      'namespace ns {\n\n\n\n\n\n\n\n\n\n\nint foo(int x) {\n  return x;\n}\n}\n');
    await writeFile(join(repoRoot, 'src', 'bar.cpp'),
      '#include "foo.h"\nint use() {\n  //\n  //\n  //\n  //\n  return ns::foo(1);\n}\n');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);
    getHeadCommit.mockResolvedValue('head-1');
    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot });
    // Import a clangd collection captured AT `commitAtCollect`.
    const { importCodeIntel } = await import('../../../mcp/stdio/ingest/code-intel/importer.js');
    const fixture = JSON.parse(await readFile(
      join(process.cwd(), 'tests/fixtures/code-intel/v02/cpp-basic-collection.json'), 'utf8'));
    fixture.session = { ...(fixture.session || {}), indexedCommit: commitAtCollect, uncommitted: {} };
    const tmp = join(repoRoot, 'coll.json');
    await writeFile(tmp, JSON.stringify(fixture));
    const dbPath = join(repoRoot, '.aify-graph', 'graph.sqlite');
    const db = openDb(dbPath);
    try { importCodeIntel(tmp, db); } finally { db.close(); }
    return { ensureFresh, dbPath };
  }
  const lspCount = (dbPath) => {
    const db = openDb(dbPath);
    try { return db.get("SELECT COUNT(*) AS c FROM edges WHERE provenance='LSP_VERIFIED'").c; }
    finally { db.close(); }
  };

  it('A: a forced rebuild at the SAME commit preserves the LSP trust spine', async () => {
    const { ensureFresh, dbPath } = await indexThenCollect('head-1');
    expect(lspCount(dbPath)).toBeGreaterThan(0);           // collected
    await ensureFresh({ repoRoot, force: true });          // tooling rebuild @ head-1
    expect(lspCount(dbPath)).toBeGreaterThan(0);           // SURVIVED via re-synthesis
  });

  it('A: a forced rebuild at a DIFFERENT commit does NOT re-stamp stale evidence', async () => {
    const { ensureFresh, dbPath } = await indexThenCollect('head-OLD');
    expect(lspCount(dbPath)).toBeGreaterThan(0);
    getHeadCommit.mockResolvedValue('head-1');             // HEAD moved since collection
    await ensureFresh({ repoRoot, force: true });
    expect(lspCount(dbPath)).toBe(0);                      // gate refused — needs fresh collect
  });

  // P1 #3 (Project S): the CMake build graph must SURVIVE the per-file
  // extraction loop, which processes the non-source CMakeLists.txt and would
  // otherwise reap the BuildTarget nodes + their edges (the bug that made them
  // vanish until BuildTarget/BuildTest joined SPECIAL_TYPES and the edges got
  // source_file='').
  it('indexes CMake build targets + link edges that survive a full index', async () => {
    await writeFile(join(repoRoot, 'CMakeLists.txt'),
      'add_library(core STATIC src/core.cpp)\nadd_executable(app src/main.cpp)\ntarget_link_libraries(app PRIVATE core)\n');
    await writeFile(join(repoRoot, 'src', 'core.cpp'), 'int core() { return 1; }\n');
    await writeFile(join(repoRoot, 'src', 'main.cpp'), 'int main() { return 0; }\n');
    getHeadCommit.mockResolvedValue('head-cmake');
    getDirtyFileEntries.mockResolvedValue([]);
    getDirtyFiles.mockResolvedValue([]);
    getChangedFiles.mockResolvedValue([]);

    const { ensureFresh } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    await ensureFresh({ repoRoot });

    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    try {
      const targets = db.all("SELECT label FROM nodes WHERE type='BuildTarget' ORDER BY label").map((r) => r.label);
      expect(targets).toEqual(['app', 'core']);
      const links = db.all(
        `SELECT f.label AS frm, t.label AS too FROM edges e
         JOIN nodes f ON f.id=e.from_id JOIN nodes t ON t.id=e.to_id
         WHERE e.relation='LINKS'`);
      expect(links.map((l) => `${l.frm}->${l.too}`)).toEqual(['app->core']);
    } finally { db.close(); }
  });
});
