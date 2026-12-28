// ⛔ THE CONSUMER IS WHERE THE DEFECT LIVED, SO THE CONSUMER IS WHERE IT IS PINNED.
//
// WorktreeState's own tests prove the type is honest. They cannot prove the verbs stopped
// laundering it — and laundering at the consumer is the entire finding: `getHeadCommit` was
// ALREADY returning null correctly, and four callers turned that null into a claim.
//
// ⛔ THE INDUCTION IS REAL, NOT MOCKED. Each case builds a temp repo with a graph, then DELETES
// `.git`. Every git query the verb makes then fails for the reason it fails in the field, through
// the real code path, with nothing stubbed. A mock would only prove I can predict my own fix.
//
// ⛔⛔ AND EVERY CASE IS A PAIR. The same repo is asked the same question twice — once healthy,
// once with git removed — because an assertion that only runs on the broken world is satisfied by
// a verb that is broken in both. The healthy half is also the over-correction guard: these lines
// print on every read in the product, so "no new noise on the happy path" is a requirement.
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

async function repo() {
  const r = await mkdtemp(join(tmpdir(), 'apg-unk-'));
  await mkdir(join(r, '.aify-graph'), { recursive: true });
  execFileSync('git', ['-C', r, 'init', '-q'], { stdio: 'ignore' });
  execFileSync('git', ['-C', r, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', 'i'], { stdio: 'ignore' });
  const commit = execFileSync('git', ['-C', r, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await writeFile(join(r, '.aify-graph', 'manifest.json'), JSON.stringify({
    commit, indexedAt: new Date().toISOString(), nodes: 1, edges: 0, schemaVersion: 4,
    extractorVersion: '0.1.0', status: 'ok', dirtyFiles: [], dirtyEdges: [], dirtyEdgeCount: 0,
  }));
  const db = openDb(join(r, '.aify-graph', 'graph.sqlite'));
  db.run(`INSERT INTO nodes (id,type,label,file_path,start_line,end_line,language,confidence,extra)
          VALUES ('a','Function','somethingElse','src/a.js',1,2,'javascript',1,'{}')`);
  db.close();
  return r;
}

// The induction. Everything else about the repo — graph, manifest, indexed commit — survives.
async function blindGit(r) {
  await rm(join(r, '.git'), { recursive: true, force: true, maxRetries: 5 });
}

describe('C1/C2 at the shared warning channel every read verb prints through', () => {
  it('★★★⛔ a failed git query DISCLOSES instead of going quiet', async () => {
    repoRoot = await repo();

    const healthy = await inspectReadFreshness({ repoRoot, verbName: 'graph_test' });
    // ⛔ C3, THE OVER-CORRECTION GUARD — and the assertion I would most regret omitting. Every
    // read verb prints this list. A caveat on the ordinary path is permanent noise on every
    // answer in the product and trains readers to skip the block that carries the real warning.
    expect(healthy.warnings.filter((w) => /could not read/i.test(w)),
      'the healthy path gains NOTHING').toEqual([]);
    expect(healthy.stale, 'and staleness is MEASURED false, not assumed').toBe(false);

    await blindGit(repoRoot);
    const blind = await inspectReadFreshness({ repoRoot, verbName: 'graph_test' });
    expect(blind.stale, 'unknown is null — not the false it used to be').toBeNull();
    const disclosures = blind.warnings.filter((w) => /could not read/i.test(w));
    expect(disclosures.length, 'both halves of the git observation failed').toBe(2);
    expect(disclosures.join('\n'), 'and each says what its silence does NOT mean')
      .toMatch(/not evidence the tree is clean/);
  }, 20_000);
});
