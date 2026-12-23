// `apg code-intel collect <language> --import` with the real language servers, through the command itself.
//
// The command collected every TypeScript and Python file, then refused to import the result: the schema's list of
// freshness values had never been given the two these backends write. The unit test hands the command a checked-in C++
// collection, so it could not see that. One case per freshness value a bundled backend can write.
import { expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tsSpawnFor } from '../../../mcp/stdio/code-intel/providers/ts-langserver.js';
import { pythonSpawnFor } from '../../../mcp/stdio/code-intel/providers/pyright.js';
import { openExistingDb } from '../../../mcp/stdio/storage/db.js';
import { run } from '../../helpers/run-async.js';

const APG = fileURLToPath(new URL('../../../bin/apg.js', import.meta.url));
const installed = [tsSpawnFor(process.cwd()), pythonSpawnFor(process.cwd())]
  .every((spawn) => spawn.command === process.execPath && existsSync(spawn.args[0]));
const TS = { 'a.ts': 'export function f(): number { return 1; }\nexport function g(): number { return f(); }\n' };

it.skipIf(!installed).each([
  ['typescript', 'tsconfig_hash', { ...TS, 'tsconfig.json': '{"include":["*.ts"]}' }],
  ['typescript', 'mtime', TS],
  ['python', 'mtime', { 'a.py': 'def f():\n    return 1\n\ndef g():\n    return f()\n' }],
])('%s, stamped %s: the collection is imported', async (language, basis, files) => {
  const root = mkdtempSync(join(tmpdir(), 'apg-collect-command-'));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    const git = (...args) => run('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
    await git('init', '-q');
    await git('add', '--all');
    await git('commit', '-qm', 'one');
    const apg = (...args) => run(process.execPath, [APG, ...args], { encoding: 'utf8', cwd: root, timeout: 90_000 });
    expect((await apg('index', root)).status).toBe(0);
    const collected = await apg('code-intel', 'collect', language, '--scope', 'all', '--import', '--project-root', root);
    expect(collected.status, collected.stderr).toBe(0);
    const db = openExistingDb(join(root, '.aify-graph', 'graph.sqlite'));
    try {
      expect(db.all('SELECT freshness_basis AS basis FROM code_intel_collections').map((row) => row.basis)).toEqual([basis]);
      expect(db.all("SELECT COUNT(*) AS n FROM edges WHERE provenance = 'LSP_VERIFIED'")[0].n).toBeGreaterThan(0);
    } finally { db.close(); }
  } finally {
    // Windows holds the folder until the servers of the command are gone, a moment after it.
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}, 120_000);
