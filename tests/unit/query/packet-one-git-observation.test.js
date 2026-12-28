// One packet call reads the target repository's HEAD and dirty state ONCE (#10).
//
// The SNAPSHOT line and the read-freshness check each ran their own `git rev-parse HEAD` and `git status --porcelain`,
// milliseconds apart, so one packet call answered the same two questions twice. Measured under the parallel unit tier,
// a fixture packet call took a median 4.8 s and up to 17 s, 99% of it in git child processes, and tests timed out on
// it. Two observations can also disagree if a commit lands between them. The packet now observes once and hands the
// same WorktreeState to both.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { execFileSync as realExecFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const seen = vi.hoisted(() => ({ root: null, reads: [] }));
vi.mock('node:child_process', async (original) => {
  const child = await original();
  return {
    ...child,
    execFileSync: (command, given = [], options = {}) => {
      const args = given.filter((arg) => arg !== '--no-optional-locks');
      const at = args[0] === '-C' ? args[1] : options?.cwd;
      if (command === 'git' && seen.root && at === seen.root) {
        const rest = args[0] === '-C' ? args.slice(2) : args;
        if (rest[0] === 'rev-parse' && rest.at(-1) === 'HEAD') seen.reads.push('head');
        if (rest[0] === 'status' && !rest.includes('--untracked-files=no')) seen.reads.push('status');
      }
      return child.execFileSync(command, given, options);
    },
  };
});

const { graphPacket } = await import('../../../mcp/stdio/query/verbs/packet.js');
const { openDb } = await import('../../../mcp/stdio/storage/db.js');

let repo;
beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), 'apg-one-observation-'));
  await mkdir(join(repo, '.aify-graph'), { recursive: true });
  realExecFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'ignore' });
  realExecFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', 'i'], { stdio: 'ignore' });
  const commit = realExecFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await writeFile(join(repo, '.aify-graph', 'manifest.json'), JSON.stringify({
    commit, indexedAt: new Date().toISOString(), nodes: 0, edges: 0, schemaVersion: 4,
    extractorVersion: '0.1.0', status: 'ok', dirtyFiles: [], dirtyEdges: [], dirtyEdgeCount: 0,
  }));
  const db = openDb(join(repo, '.aify-graph', 'graph.sqlite'));
  db.run(`INSERT INTO nodes (id,type,label,file_path,start_line,end_line,language,confidence,extra)
          VALUES ('f1','File','Palette.h','engine/Palette.h',1,1,'cpp',1,'{}')`);
  db.run(`INSERT INTO nodes (id,type,label,file_path,start_line,end_line,language,confidence,extra)
          VALUES ('s1','Class','Material','engine/Palette.h',3,9,'cpp',1,'{}')`);
  db.close();
  seen.root = repo;
});
afterAll(async () => { seen.root = null; await rm(repo, { recursive: true, force: true }); });

// A file target reaches the freshness check through graph_consequences; a symbol target only renders the snapshot.
it.each(['engine/Palette.h', 'Material'])('packet(%s) reads HEAD and dirty state once each', async (target) => {
  seen.reads = [];
  const out = await graphPacket({ repoRoot: repo, target });
  expect(out, 'the snapshot must still be rendered from the observation').toMatch(/^SNAPSHOT: indexed=\S+ head=\S+ dirty=0 /m);
  expect(seen.reads.filter((r) => r === 'head'), `HEAD reads: ${seen.reads.join(', ')}`).toHaveLength(1);
  expect(seen.reads.filter((r) => r === 'status'), `status reads: ${seen.reads.join(', ')}`).toHaveLength(1);
}, 60_000);
