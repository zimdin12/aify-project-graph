// graph_packet never starts an index (#24).
//
// On a repository with no graph, the packet's symbol lookup ran graph_consequences, whose freshness check bootstrapped
// a full index. The lookup is raced against a budget, and the budget stopped the wait but not the index: the caller had
// its answer while the index kept running and wrote .aify-graph/graph.sqlite afterwards. Indexing is now explicit. The
// packet says the repository is not indexed and names graph_index, and nothing it started outlives it.
//
// Each case runs the packet in a child process that stays alive after the answer, so abandoned work has time to write.
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { exec, run } from '../../helpers/run-async.js';

const verb = (name) => pathToFileURL(fileURLToPath(new URL(`../../../mcp/stdio/${name}`, import.meta.url))).href;
const PACKET = `
const { graphPacket } = await import(process.argv[1]);
const out = await graphPacket({ repoRoot: process.argv[2], target: 'alpha' });
console.log(JSON.stringify({ out }));
await new Promise((resolve) => setTimeout(resolve, Number(process.argv[3])));
`;
const INDEX = `
const { ensureFresh } = await import(process.argv[1]);
await ensureFresh({ repoRoot: process.argv[2] });
`;

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function unindexedRepo() {
  const root = mkdtempSync(join(tmpdir(), 'apg-no-bootstrap-'));
  roots.push(root);
  writeFileSync(join(root, 'a.js'), 'export function alpha() { return 1; }\nexport function beta() { return alpha(); }\n');
  writeFileSync(join(root, '.gitignore'), '.aify-graph/\n');
  await exec('git', ['-C', root, 'init', '-q']);
  await exec('git', ['-C', root, 'add', '-A']);
  await exec('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture']);
  return root;
}

const graphWritten = (root) => ['graph.sqlite', '.write.lock.lock'].filter((f) => existsSync(join(root, '.aify-graph', f)));

async function packetIn(root, { budgetMs, aliveMs }) {
  const env = { ...process.env, APG_LIVE_BUDGET_MS: String(budgetMs) };
  const child = await run(process.execPath, ['--input-type=module', '-e', PACKET, verb('query/verbs/packet.js'), root, String(aliveMs)],
    { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout.trim().split('\n').at(-1)).out;
}

describe('graph_packet on a repository with no graph', () => {
  it('★★★⛔ starts no index that outlives its answer, even when the lookup budget expires', async () => {
    const root = await unindexedRepo();
    const out = await packetIn(root, { budgetMs: 1, aliveMs: 15_000 });
    expect(graphWritten(root), 'nothing the packet started may write a graph after it answered').toEqual([]);
    expect(out, 'the answer must name the explicit way to index').toMatch(/graph_index/);
  }, 120_000);

  it('★★★ with an ample budget it still answers "not indexed" rather than bootstrapping', async () => {
    const root = await unindexedRepo();
    const out = await packetIn(root, { budgetMs: 60_000, aliveMs: 2_000 });
    expect(graphWritten(root)).toEqual([]);
    expect(out).toMatch(/not indexed/i);
    expect(out).toMatch(/graph_index/);
  }, 120_000);

  it('★★ CONTROL: an explicit index of the same fixture still builds the graph, and the check sees it', async () => {
    const root = await unindexedRepo();
    const child = await run(process.execPath, ['--input-type=module', '-e', INDEX, verb('freshness/orchestrator.js'), root],
      { cwd: root, encoding: 'utf8', timeout: 120_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(graphWritten(root)).toContain('graph.sqlite');
  }, 120_000);
});
