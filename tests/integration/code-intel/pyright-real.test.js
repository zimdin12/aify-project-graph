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
    // A submodule: a repository of its own in a folder, of which this one knows only the commit.
    const child = path.join(project, 'child'); fs.mkdirSync(child);
    fs.writeFileSync(path.join(child, 'kept.py'), 'from a_core import shared\nshared(3)\n');
    const inChild = (...args) => execFileSync('git', ['-C', child, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
    inChild('init', '-q'); inChild('add', '.'); inChild('commit', '-qm', 'x');
    git('update-index', '--add', '--cacheinfo', `160000,${inChild('rev-parse', 'HEAD')},child`); git('commit', '-qm', 'child');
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
    expect(files, 'only the submodule knows which of its files count').not.toContain('child/kept.py');
  }, 60000);

  describe('that changed since the server started', () => {
    const at = async () => {
      const { value } = await providerReaders({ repoRoot: project, head: 'HEAD' }).readLive('references', { file: 'a_core.py', line: 1, col: 5 });
      expect(value.evidence.ready).toBe(true);
      return value.references.map(({ path: file, range }) => `${file}:${range.start.line}`).filter((use) => use.startsWith('z_')).sort();
    };
    const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true }); fs.writeFileSync(path.join(project, file), text); };

    it('★★★ has the lines and calls of an edited file', async () => {
      expect(await at()).toEqual(['z_use.py:1', 'z_use.py:5']);
      write('z_use.py', '# moved\nfrom a_core import shared\n\n\ndef use():\n    return shared(1) + shared(3)\n');
      expect(await at()).toEqual(['z_use.py:2', 'z_use.py:6', 'z_use.py:6']);
    }, 60000);

    it('★★★ has the edit of a file that an earlier question left open, also when this one names another file', async () => {
      const uses = async (file, line, col) => (await codeIntelReferences({ repoRoot: project, file, line, col, waitForReadyMs: 20_000 })).referenceLocations
        .map(({ file: name, range }) => `${name}:${range.start.line}`).filter((use) => use.startsWith('z_')).sort();
      const before = fs.readFileSync(path.join(project, 'z_use.py'), 'utf8');
      await uses('z_use.py', 5, 5);
      const asked = await uses('a_core.py', 1, 5);
      write('z_use.py', `# moved again\n${before}`);
      expect(await uses('a_core.py', 1, 5)).toEqual(asked.map((use) => use.replace(/\d+$/u, (line) => Number(line) + 1)));
      expect(asked.length).toBeGreaterThan(0);
      write('z_use.py', before);
    }, 60000);

    it('★★★ has a new and a renamed file, and not the old name', async () => {
      write('z_more.py', 'from a_core import shared\nshared(4)\n');
      expect(await at()).toEqual(['z_more.py:1', 'z_more.py:2', 'z_use.py:2', 'z_use.py:6', 'z_use.py:6']);
      fs.renameSync(path.join(project, 'z_more.py'), path.join(project, 'z_other.py'));
      expect(await at()).toEqual(['z_other.py:1', 'z_other.py:2', 'z_use.py:2', 'z_use.py:6', 'z_use.py:6']);
    }, 60000);

    it('★★★ follows other settings, and a new file they exclude does not leave it waiting', async () => {
      write('pyrightconfig.json', '{ "exclude": ["z_other.py", "apart"] }');
      expect(await at()).toEqual(['z_use.py:2', 'z_use.py:6', 'z_use.py:6']);
      write('apart/new.py', 'from a_core import shared\nshared(5)\n');
      expect(await at()).toEqual(['z_use.py:2', 'z_use.py:6', 'z_use.py:6']);
    }, 60000);
  });

  it('is said to be possibly missing when the configuration names no file', async () => {
    await shutdownAllSessions();
    fs.writeFileSync(path.join(project, 'pyrightconfig.json'), '{ "include": ["nowhere"] }');
    const answer = await providerReaders({ repoRoot: project, head: 'HEAD' }).readLive('references', { file: 'a_core.py', line: 1, col: 5 });
    expect(answer.value.references).toEqual([]);
    expect(answer.value.evidence).toMatchObject({ ready: false, fallback: expect.stringMatching(/^Locations may be missing/u) });
  }, 60000);
});
