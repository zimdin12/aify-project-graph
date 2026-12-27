// With the real servers. `use` calls `shared` through bridge.py. When only bridge.py turns to another module, both ends of the
// old link are unchanged and the link is still wrong, so it must never be confirmed again, not even beside the right one.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { graphCollectCodeIntel } from '../../../mcp/stdio/query/verbs/collect_code_intel.js';
import { graphIndex } from '../../../mcp/stdio/query/verbs/index.js';
import { openDb } from '../../../mcp/stdio/storage/db.js';

let base; let repo;
const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
const write = (path, text) => writeFileSync(join(repo, path), text);
const commit = () => { git('add', '-A'); git('commit', '-qm', 'x'); };
const targets = () => {
  const db = openDb(join(repo, '.aify-graph', 'graph.sqlite'));
  try {
    return db.all(`SELECT DISTINCT t.file_path AS file FROM edges e JOIN nodes t ON t.id = e.to_id JOIN nodes f ON f.id = e.from_id
      WHERE e.provenance = 'LSP_VERIFIED' AND f.label = 'client' ORDER BY 1`).map((row) => row.file);
  } finally { db.close(); }
};
const collect = (language, file, operations = ['symbols', 'references']) => graphCollectCodeIntel({ repoRoot: repo, language, scope: 'files', files: [file], operations });

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'apg-bridge-')));
  repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', repo]); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  write('.gitignore', '.aify-graph/\n');
  write('core.py', 'def shared():\n    return 1\n');
  write('alternative.py', 'def shared():\n    return 2\n');
  write('bridge.py', 'from core import shared\n');
  write('use.py', 'from bridge import shared\n\ndef client():\n    return shared()\n');
  write('tsconfig.json', '{"include": ["*.ts"]}\n');
  write('part.ts', 'export function part() { return 1; }\n');
  write('whole.ts', "import { part } from './part';\nexport function client() { return part(); }\n");
  commit();
});
afterEach(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* win lock */ } });

it('★★★ a link through a changed file is not confirmed any more, and never beside the new one', async () => {
  await ensureFresh({ repoRoot: repo });
  await collect('python', 'core.py');
  expect(targets(), 'precondition: the server confirms the call').toEqual(['core.py']);

  write('bridge.py', 'from alternative import shared\n'); commit();
  await ensureFresh({ repoRoot: repo });
  expect(targets(), 'nobody has confirmed anything about the new files').toEqual([]);

  await collect('python', 'core.py');
  await collect('python', 'alternative.py');
  write('README.md', '# Text\n'); commit();
  await ensureFresh({ repoRoot: repo });
  expect(targets()).toEqual(['alternative.py']);
  await ensureFresh({ repoRoot: repo, force: true });
  expect(targets(), 'a forced build says the same').toEqual(['alternative.py']);
}, 120_000);

it('★★★ graph_index names the language whose links went, and the one that kept its links', async () => {
  await graphIndex({ repoRoot: repo });
  await collect('python', 'core.py');
  write('data.txt', '1\n'); commit();
  await collect('typescript', 'part.ts');
  expect(targets(), 'precondition: both servers confirmed a call').toEqual(['core.py', 'part.ts']);

  const first = await graphIndex({ repoRoot: repo });
  expect(first.trustSpineDropped).toMatchObject({ languages: ['python'], stillConfirmed: ['typescript'] });
  expect(first.trustSpineDropped.after).toEqual({ typescript: first.trustSpineDropped.before.typescript });
  expect(first.nextAction).toMatch(/graph_collect_code_intel for python:/u);
  expect(targets()).toEqual(['part.ts']);

  write('data.txt', '2\n'); commit();
  expect((await graphIndex({ repoRoot: repo })).trustSpineDropped).toMatchObject({ languages: ['typescript'], stillConfirmed: [] });
}, 120_000);

it('★★★ and says nothing of a language that had symbols and no confirmed link', async () => {
  await graphIndex({ repoRoot: repo });
  await collect('python', 'core.py');
  await collect('typescript', 'part.ts', ['symbols']);
  expect(targets(), 'precondition').toEqual(['core.py']);

  write('data.txt', '1\n'); commit();
  expect((await graphIndex({ repoRoot: repo })).trustSpineDropped).toMatchObject({ languages: ['python'], stillConfirmed: [] });
}, 120_000);
