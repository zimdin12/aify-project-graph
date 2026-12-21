// deploy-skills removes an installed copy of a retired skill only when it is provably one APG shipped.
//
// The skills folders are shared: other products install there and people edit what they find. So the rule is the file
// set and bytes of a version in git history, never the name. Each refusal below is a copy a name check would delete.
//
// Run as the real script against a scratch home; see deploy-skills-refuses-foreign-links.test.js for that guard.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RETIRED_SKILLS, shippedVersions } from '../../../scripts/lib/retired-skills.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = join(REPO, 'scripts', 'deploy-skills.mjs');
const LINK = process.platform === 'win32' ? 'junction' : 'dir';
const NAME = 'graph-guide';
let base; let home; let root;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'apg-retired-'));
  home = join(base, 'home');
  root = join(home, '.claude', 'skills');
  mkdirSync(root, { recursive: true });
});
afterEach(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* win lock */ } });

function gitEnv() { return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))); }

/** Install one shipped version of a retired skill: 0 is the last one shipped, -1 the first. */
function install(name, version = 0, transform = (bytes) => bytes) {
  const versions = shippedVersions(REPO, 'claude-code', name);
  for (const [rel, id] of Object.entries(versions.at(version))) {
    const { stdout, status } = spawnSync('git', ['cat-file', 'blob', id], { cwd: REPO, env: gitEnv() });
    if (status !== 0) throw new Error(`no blob ${id}`);
    const dest = join(root, name, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, transform(stdout));
  }
  return versions.length;
}

function run(...flags) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.CODEX_HOME; delete env.HERMES_HOME;
  const seen = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("os").homedir())'], { env, encoding: 'utf8' }).stdout;
  if (seen !== home) throw new Error(`refusing to run deploy-skills: the child's home is ${seen}, not the scratch ${home}`);
  const out = spawnSync(process.execPath, [SCRIPT, ...flags], { env, encoding: 'utf8' });
  const report = JSON.parse(out.stdout.slice(out.stdout.indexOf('{')));
  return { status: out.status, ...report.runtimes.find((r) => r.runtime === 'claude-code').roots[0] };
}
const installed = (name) => existsSync(join(root, name));

describe('deploy-skills and retired skills', () => {
  it('★★★ every retired skill, as last shipped, is removed; other folders stay and the replacement is installed', () => {
    for (const name of RETIRED_SKILLS) install(name);
    mkdirSync(join(root, 'graph-something-else'));
    writeFileSync(join(root, 'graph-something-else', 'SKILL.md'), 'someone else\n');
    const { retired, ok, status } = run();
    expect(retired).toEqual({ removed: [...RETIRED_SKILLS], present: [] });
    expect(readdirSync(root).filter((n) => RETIRED_SKILLS.includes(n))).toEqual([]);
    expect(installed('graph-something-else'), 'a name off the list is never touched').toBe(true);
    expect(existsSync(join(root, 'aify-project-graph', 'references', 'build.md')), 'the steps moved here').toBe(true);
    expect([ok, status]).toEqual([true, 0]);
  });

  it('★★★ an older shipped version is removed too', () => {
    expect(install(NAME, -1), 'the first version must differ from the last for this to mean anything').toBeGreaterThan(1);
    expect(run().retired.removed).toEqual([NAME]);
    expect(installed(NAME)).toBe(false);
  });

  it('a shipped copy with CRLF line endings is still a shipped copy', () => {
    install(NAME, 0, (bytes) => Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n').replaceAll('\n', '\r\n')));
    expect(run().retired.removed).toEqual([NAME]);
  });

  const EDITS = {
    'one edited byte': () => {
      const file = join(root, NAME, 'SKILL.md');
      const text = readFileSync(file, 'utf8');
      writeFileSync(file, `${text.slice(0, -2)}!${text.slice(-1)}`);
    },
    'an extra file': () => writeFileSync(join(root, NAME, 'my-notes.md'), 'mine\n'),
    'a file in an extra folder': () => { mkdirSync(join(root, NAME, 'notes')); writeFileSync(join(root, NAME, 'notes', 'a.md'), 'mine\n'); },
  };
  it.each(Object.keys(EDITS))('★★★ a copy with %s is refused by name and kept, even with --force', (edit) => {
    install(NAME);
    EDITS[edit]();
    const before = readdirSync(join(root, NAME)).map((f) => f);
    const { retired, ok } = run('--force');
    expect(retired.removed).toEqual([]);
    expect(retired.present).toMatchObject([{ name: NAME, state: 'not_ours' }]);
    expect(retired.present[0].detail).toMatch(/^retired name, not ours, left: it differs from all \d+ versions/);
    expect(readdirSync(join(root, NAME))).toEqual(before);
    expect(ok, 'someone else\'s copy is not this deploy\'s failure').toBe(true);
  });

  it('★★★ a copy with a missing file is refused and kept', () => {
    install('graph-build-intelligence');
    rmSync(join(root, 'graph-build-intelligence', 'prompts', 'file-summarizer.md'));
    expect(run().retired.present).toMatchObject([{ name: 'graph-build-intelligence', state: 'not_ours' }]);
    expect(installed('graph-build-intelligence')).toBe(true);
  });

  it('★★★ a link under a retired name is left, and so is what it points at', () => {
    install(NAME);
    const outside = join(base, 'other-product');
    cpSync(join(root, NAME), outside, { recursive: true });
    rmSync(join(root, NAME), { recursive: true });
    symlinkSync(outside, join(root, NAME), LINK);
    expect(run('--force').retired.present).toMatchObject([{ name: NAME, state: 'not_ours' }]);
    expect(installed(NAME)).toBe(true);
    expect(existsSync(join(outside, 'SKILL.md'))).toBe(true);
  });

  it('★★★ --check reports both kinds and removes neither', () => {
    run(); // everything else in sync, so the verdict below is about the retired copies
    install(NAME);
    install('graph-dashboard');
    writeFileSync(join(root, 'graph-dashboard', 'my-notes.md'), 'mine\n');
    const { retired, ok, status } = run('--check');
    expect(retired.removed).toEqual([]);
    expect(retired.present.map((r) => [r.name, r.state])).toEqual([['graph-dashboard', 'not_ours'], [NAME, 'ours']]);
    expect([installed(NAME), installed('graph-dashboard')]).toEqual([true, true]);
    expect([ok, status], 'a shipped copy still installed is unfinished work').toEqual([false, 1]);
  });

  it('★★★ nothing is removed while the skill that replaces them is not in sync', () => {
    install(NAME);
    const core = join(root, 'aify-project-graph');
    mkdirSync(core, { recursive: true });
    writeFileSync(join(core, 'SKILL.md'), 'a local edit, newer than the source\n');
    const { retired } = run();
    expect(readFileSync(join(core, 'SKILL.md'), 'utf8'), 'precondition: the edit was refused').toMatch(/local edit/);
    expect(retired.removed).toEqual([]);
    expect(installed(NAME)).toBe(true);
  });
});

describe('deploy-skills installs a skill\'s whole folder', () => {
  it('★★★ a changed reference file is reported by --check and repaired by a deploy', () => {
    run();
    const file = join(root, 'aify-project-graph', 'references', 'tasks.md');
    const shipped = readFileSync(file, 'utf8');
    rmSync(file);
    expect(run('--check').failures).toMatchObject([{ name: 'aify-project-graph/references/tasks.md', state: 'missing' }]);
    run();
    expect(readFileSync(file, 'utf8')).toBe(shipped);
  });

  it('★★★ a references folder that links outside the root is foreign, and nothing is written through it', () => {
    const outside = join(base, 'elsewhere');
    mkdirSync(outside);
    mkdirSync(join(root, 'aify-project-graph'));
    symlinkSync(outside, join(root, 'aify-project-graph', 'references'), LINK);
    const { failures } = run('--force');
    expect(failures.find((f) => f.name === 'aify-project-graph/references/tasks.md')?.state).toBe('foreign');
    expect(readdirSync(outside)).toEqual([]);
  });
});
