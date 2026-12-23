// Real pyright integration. Bundled plugin dep, so normally runs; self-skips if
// the package can't be resolved.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { codeIntelReferences, codeIntelSymbols } from '../../../mcp/stdio/query/verbs/code_intel_live.js';
import { _resetSessions, shutdownAllSessions } from '../../../mcp/stdio/code-intel/live.js';
import { providerReaders } from '../../../scripts/lib/provider-readers.mjs';
import { createPyrightProvider, pythonSpawnFor } from '../../../mcp/stdio/code-intel/providers/pyright.js';

const spawn = pythonSpawnFor(process.cwd());
const serverAvailable = spawn.command === process.execPath && fs.existsSync(spawn.args[0]);
const d = serverAvailable ? describe : describe.skip;

let repo;
function writeFixture() {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-pyreal-'));
  fs.writeFileSync(path.join(repo, 'calc.py'), 'def add(a, b):\n    return a + b\n\ndef double(x):\n    return add(x, x)\n\nprint(add(1, 2))\nprint(double(4))\n');
}

d('pyright (real) — live verbs', () => {
  beforeAll(() => { _resetSessions(); writeFixture(); });
  afterAll(async () => { await shutdownAllSessions(); _resetSessions(); });

  it('codeIntelSymbols returns the outline (language inferred from .py)', async () => {
    const r = await codeIntelSymbols({ repoRoot: repo, file: 'calc.py' });
    expect(r.status).toBe('ok');
    const names = (r.symbols || []).map((s) => s.name || s.qname);
    expect(names).toContain('add');
    expect(names).toContain('double');
  }, 30000);

  it('codeIntelReferences resolves callers but is NEVER exhaustive (Python dynamic dispatch)', async () => {
    const r = await codeIntelReferences({ repoRoot: repo, file: 'calc.py', line: 1, col: 5, waitForReadyMs: 6000 });
    expect(r.status).toBe('ok');
    expect((r.referenceLocations || []).length).toBeGreaterThan(0); // found the call sites
    expect(r.evidence.exhaustive).toBe(false);                      // honest: a floor, not a ceiling
    // the duck-typing caveat is surfaced so an agent verifies before deleting
    expect([r.evidence.fallback, ...(r.evidence.warnings || [])].join(' ')).toMatch(/duck typing|dynamic|getattr|floor/i);
  }, 30000);
});

d('pyright (real) — collection', () => {
  afterAll(async () => { await shutdownAllSessions(); _resetSessions(); });
  it('collect(scope:all) yields relative-path records with mtime freshness', async () => {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-pycol-'));
    fs.writeFileSync(path.join(r, 'm.py'), 'def f():\n    return 1\n\ndef g():\n    return f()\n');
    const env = await createPyrightProvider().collect({ projectRoot: r, scope: 'all', operations: ['symbols', 'references'] });
    expect(env.status).toBe('ok');
    expect(env.provider).toBe('pyright');
    const refs = env.records.filter((rec) => rec.kind === 'reference' && rec.file);
    expect(refs.every((rec) => !rec.file.startsWith('file:'))).toBe(true);
    expect(env.session.freshnessBasis).toBe('mtime');
  }, 30000);
});

// Every test above has one file. pyright then answers without knowing the project, which hid that it never had one.
d('pyright (real): a use in a file nobody opened', () => {
  let project;
  beforeAll(() => {
    _resetSessions();
    project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'apg-pyfiles-')));
    fs.writeFileSync(path.join(project, 'a_core.py'), 'def shared(x):\n    return x\n');
    fs.writeFileSync(path.join(project, '.gitignore'), 'made/\n/lib/\ntools/*\n!tools/keep.py\n');
    for (const file of ['made/copy.py', 'tools/keep.py', 'src/lib/use.py']) {
      fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      fs.writeFileSync(path.join(project, file), 'from a_core import shared\nshared(2)\n');
    }
    fs.writeFileSync(path.join(project, 'z_use.py'), 'from a_core import shared\n\n\ndef use():\n    return shared(1)\n');
    const git = (...args) => execFileSync('git', ['-C', project, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x');
  });
  afterAll(async () => { await shutdownAllSessions(); _resetSessions(); });

  it('is in the first references answer of a new worker', async () => {
    const answer = await providerReaders({ repoRoot: project, head: 'HEAD' }).readLive('references', { file: 'a_core.py', line: 1, col: 5 });
    expect(answer.value?.references.map(({ path: file, range }) => `${file}:${range.start.line}`)).toEqual(expect.arrayContaining(['z_use.py:1', 'z_use.py:5']));
    expect(answer.value.evidence.ready).toBe(true);
  }, 60000);

  it('is in a collection, which opens the files one after another', async () => {
    const { status, records } = await createPyrightProvider().collect({ projectRoot: project, scope: 'all', operations: ['references'] });
    expect(status).toBe('ok');
    const files = records.filter(({ kind }) => kind === 'reference').map(({ file }) => file);
    expect(files, 'the last two are tracked, whatever a simple reading of .gitignore says').toEqual(expect.arrayContaining(['z_use.py', 'tools/keep.py', 'src/lib/use.py']));
    expect(files, 'a file git ignores is not in the graph').not.toContain('made/copy.py');
  }, 60000);

  it('is said to be possibly missing after its file was renamed, which the server does not know', async () => {
    const ask = () => providerReaders({ repoRoot: project, head: 'HEAD' }).readLive('references', { file: 'a_core.py', line: 1, col: 5 });
    expect((await ask()).value.references.map(({ path: file }) => file)).toContain('z_use.py');
    fs.renameSync(path.join(project, 'z_use.py'), path.join(project, 'z_new.py'));
    const { value } = await ask();
    expect(value.references.map(({ path: file }) => file)).not.toContain('z_use.py');
    expect(value.evidence).toMatchObject({ ready: false, fallback: expect.stringMatching(/added or renamed since/u) });
  }, 60000);

  it('is said to be possibly missing when the configuration names no file', async () => {
    await shutdownAllSessions();
    fs.writeFileSync(path.join(project, 'pyrightconfig.json'), '{ "include": ["nowhere"] }');
    const answer = await providerReaders({ repoRoot: project, head: 'HEAD' }).readLive('references', { file: 'a_core.py', line: 1, col: 5 });
    expect(answer.value.references).toEqual([]);
    expect(answer.value.evidence).toMatchObject({ ready: false, fallback: expect.stringMatching(/^Locations may be missing/u) });
  }, 60000);
});
