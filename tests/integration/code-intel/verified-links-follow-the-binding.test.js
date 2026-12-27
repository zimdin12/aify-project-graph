// With the real server. `use` calls `shared` through bridge.py. When only bridge.py turns to another module, both ends of the
// old link are unchanged and the link is still wrong, so it must never be confirmed again, not even beside the right one.
import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { graphCollectCodeIntel } from '../../../mcp/stdio/query/verbs/collect_code_intel.js';
import { openDb } from '../../../mcp/stdio/storage/db.js';

it('★★★ a link through a changed file is not confirmed any more, and never beside the new one', async () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'apg-bridge-')));
  const repo = join(base, 'repo');
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  const write = (path, text) => writeFileSync(join(repo, path), text);
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'x'); };
  const withDb = (use) => { const db = openDb(join(repo, '.aify-graph', 'graph.sqlite')); try { return use(db); } finally { db.close(); } };
  const targets = () => withDb((db) => db.all(`SELECT DISTINCT t.file_path AS file FROM edges e JOIN nodes t ON t.id = e.to_id JOIN nodes f ON f.id = e.from_id
    WHERE e.provenance = 'LSP_VERIFIED' AND f.label = 'client' ORDER BY 1`).map((row) => row.file));
  const collect = (file) => graphCollectCodeIntel({ repoRoot: repo, language: 'python', scope: 'files', files: [file], operations: ['symbols', 'references'] });
  try {
    execFileSync('git', ['init', '-q', repo]); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    write('.gitignore', '.aify-graph/\n');
    write('core.py', 'def shared():\n    return 1\n');
    write('alternative.py', 'def shared():\n    return 2\n');
    write('bridge.py', 'from core import shared\n');
    write('use.py', 'from bridge import shared\n\ndef client():\n    return shared()\n');
    commit();
    await ensureFresh({ repoRoot: repo });
    await collect('core.py');
    expect(targets(), 'precondition: the server confirms the call').toEqual(['core.py']);

    write('bridge.py', 'from alternative import shared\n'); commit();
    await ensureFresh({ repoRoot: repo });
    expect(targets(), 'nobody has confirmed anything about the new files').toEqual([]);

    await collect('core.py');
    await collect('alternative.py');
    write('README.md', '# Text\n'); commit();
    await ensureFresh({ repoRoot: repo });
    expect(targets()).toEqual(['alternative.py']);
    await ensureFresh({ repoRoot: repo, force: true });
    expect(targets(), 'a forced build says the same').toEqual(['alternative.py']);
  } finally { try { rmSync(base, { recursive: true, force: true }); } catch { /* win lock */ } }
}, 120_000);
