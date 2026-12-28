// An empty list of changed files means "none" only when git could be read. dirtyFilesKnown says which.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspectReadFreshness } from '../../../mcp/stdio/query/verbs/read_freshness.js';
import { openDb } from '../../../mcp/stdio/storage/db.js';

let repoRoot;
afterEach(async () => {
  if (repoRoot) { try { await rm(repoRoot, { recursive: true, force: true }); } catch { /* win lock */ } }
  repoRoot = undefined;
});

describe('dirtyFilesKnown is measured, not assumed', () => {
  it('★★★⛔ true on a readable tree, false when git cannot be read', async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'apg-one-obs-'));
    await mkdir(join(repoRoot, '.aify-graph'), { recursive: true });
    execFileSync('git', ['-C', repoRoot, 'init', '-q'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoRoot, '-c', 'user.email=t@t', '-c', 'user.name=t',
      'commit', '--allow-empty', '-qm', 'i'], { stdio: 'ignore' });
    const commit = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    await writeFile(join(repoRoot, '.aify-graph', 'manifest.json'), JSON.stringify({
      commit, indexedAt: new Date().toISOString(), nodes: 1, edges: 0, schemaVersion: 4,
      extractorVersion: '0.1.0', status: 'ok', dirtyFiles: [], dirtyEdges: [], dirtyEdgeCount: 0,
    }));
    // ⛔ A REAL graph.sqlite, AND MY FIRST FIXTURE HAD NONE. Without it inspectReadFreshness takes
    // the `!existsSync(dbPath)` exit, which does no git work at all and honestly reports
    // dirtyFilesKnown:false — so the test failed against CORRECT code. The fixture was measuring a
    // different path from the one it named, which is the derived-expectation trap: I would have
    // "fixed" working code to satisfy a scenario I had not actually constructed.
    const db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
    db.run(`INSERT INTO nodes (id,type,label,file_path,start_line,end_line,language,confidence,extra)
            VALUES ('a','Function','f','src/a.js',1,2,'javascript',1,'{}')`);
    db.close();

    const healthy = await inspectReadFreshness({ repoRoot, verbName: 'graph_test' });
    expect(healthy.dirtyFilesKnown, 'a readable tree is KNOWN').toBe(true);
    expect(healthy.dirtyFiles).toEqual([]);

    // ⛔ Both arms on the same repo. An assertion that only runs on the broken world is satisfied
    // by a flag that is false always — which would mark every healthy answer unobserved.
    await rm(join(repoRoot, '.git'), { recursive: true, force: true, maxRetries: 5 });
    const blind = await inspectReadFreshness({ repoRoot, verbName: 'graph_test' });
    expect(blind.dirtyFilesKnown, 'an unreadable tree is NOT known').toBe(false);
    expect(blind.dirtyFiles, 'and the list is still empty — which is exactly why the flag is needed')
      .toEqual([]);
  }, 20_000);
});
