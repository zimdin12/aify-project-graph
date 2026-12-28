// remove-old-skills deletes an installed copy of a retired skill only when it is provably one APG shipped.
//
// The skills folders are shared: other products install there and people edit what they find. So the rule is the file
// set and bytes of a version in git history, never the name. Each refusal below is a copy a name check would delete.
//
// Run as the real script against a scratch home.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RETIRED_SKILLS, shippedVersions } from '../../../scripts/lib/retired-skills.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = join(REPO, 'scripts', 'remove-old-skills.mjs');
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
function install(name, version = 0, transform = (bytes) => bytes, { runtime = 'claude-code', into = root } = {}) {
  const versions = shippedVersions(REPO, runtime, name);
  for (const [rel, id] of versions.at(version)) {
    const { stdout, status } = spawnSync('git', ['cat-file', 'blob', id], { cwd: REPO, env: gitEnv() });
    if (status !== 0) throw new Error(`no blob ${id}`);
    const dest = join(into, name, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, transform(stdout));
  }
  return versions.length;
}

let extraEnv = {};
function run(...flags) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const name of ['CODEX_HOME', 'HERMES_HOME', 'CURSOR_SKILLS_DIR']) delete env[name];
  Object.assign(env, extraEnv);
  const seen = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("os").homedir())'], { env, encoding: 'utf8' }).stdout;
  if (seen !== home) throw new Error(`refusing to run: the child's home is ${seen}, not the scratch ${home}`);
  const out = spawnSync(process.execPath, [SCRIPT, ...flags], { env, encoding: 'utf8' });
  return { status: out.status, text: out.stdout };
}
const installed = (name) => existsSync(join(root, name));
const refused = (name) => new RegExp(`not ours .*${name}: retired name, not ours, left: `, 'u');

describe('remove-old-skills', () => {
  it('★★★ every retired skill, as last shipped, is removed; other folders stay', () => {
    for (const name of RETIRED_SKILLS) install(name);
    mkdirSync(join(root, 'graph-something-else'));
    writeFileSync(join(root, 'graph-something-else', 'SKILL.md'), 'someone else\n');
    const { text, status } = run('--remove');
    expect(readdirSync(root), 'a name off the list is never touched').toEqual(['graph-something-else']);
    expect(text.match(/^removed /gmu)).toHaveLength(RETIRED_SKILLS.length);
    expect(status).toBe(0);
  });

  it.each(['codex', 'hermes', 'cursor'])('★★ the folder of %s is looked at too', (runtime) => {
    const into = join(home, `.${runtime}`, 'skills');
    install('aify-project-graph', 0, undefined, { runtime, into });
    expect(existsSync(join(into, 'aify-project-graph', 'SKILL.md')), 'precondition').toBe(true);
    expect(run('--remove').status).toBe(0);
    expect(readdirSync(into)).toEqual([]);
  });

  it.each([['CODEX_HOME', 'codex', 'skills'], ['HERMES_HOME', 'hermes', 'skills'], ['CURSOR_SKILLS_DIR', 'cursor', '']])('★★ so is the folder %s names', (variable, runtime, skills) => {
    const elsewhere = join(base, 'elsewhere');
    install(NAME, 0, undefined, { runtime, into: join(elsewhere, skills) });
    extraEnv = { [variable]: elsewhere };
    try { expect(run('--remove').text).toMatch(/^removed .*elsewhere/mu); } finally { extraEnv = {}; }
    expect(existsSync(join(elsewhere, skills, NAME))).toBe(false);
  });

  it('★★★ an older shipped version is removed too', () => {
    expect(install(NAME, -1), 'the first version must differ from the last for this to mean anything').toBeGreaterThan(1);
    run('--remove');
    expect(installed(NAME)).toBe(false);
  });

  it('a shipped copy with CRLF line endings is still a shipped copy', () => {
    install(NAME, 0, (bytes) => Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n').replaceAll('\n', '\r\n')));
    run('--remove');
    expect(installed(NAME)).toBe(false);
  });

  const EDITS = {
    'one edited byte': () => {
      const file = join(root, NAME, 'SKILL.md');
      const text = readFileSync(file, 'utf8');
      writeFileSync(file, `${text.slice(0, -2)}!${text.slice(-1)}`);
    },
    'an extra file': () => writeFileSync(join(root, NAME, 'my-notes.md'), 'mine\n'),
    'an extra file named __proto__': () => writeFileSync(join(root, NAME, '__proto__'), 'mine\n'),
    'an extra file named __proto__ in one of its folders': () => { mkdirSync(join(root, NAME, 'notes')); writeFileSync(join(root, NAME, 'notes', '__proto__'), 'mine\n'); },
    'an extra file named constructor': () => writeFileSync(join(root, NAME, 'constructor'), 'mine\n'),
    'a file in an extra folder': () => { mkdirSync(join(root, NAME, 'notes')); writeFileSync(join(root, NAME, 'notes', 'a.md'), 'mine\n'); },
  };
  it.each(Object.keys(EDITS))('★★★ a copy with %s is refused by name and kept', (edit) => {
    install(NAME);
    EDITS[edit]();
    const holds = () => readdirSync(join(root, NAME), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
      .map((e) => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), 'latin1')]);
    const before = holds();
    const { text, status } = run('--remove');
    expect(text).toMatch(refused(NAME));
    expect(holds(), 'every file, byte for byte').toEqual(before);
    expect(status, 'somebody else\'s copy is not unfinished work').toBe(0);
  });

  it('★★★ a copy with a missing file is refused and kept', () => {
    install('graph-build-intelligence');
    rmSync(join(root, 'graph-build-intelligence', 'prompts', 'file-summarizer.md'));
    expect(run('--remove').text).toMatch(refused('graph-build-intelligence'));
    expect(installed('graph-build-intelligence')).toBe(true);
  });

  // What lies behind a link belongs to whoever made the folder, wherever it is: outside, beside the copy, or above it.
  const LINKS = {
    'to another product': () => { const to = join(base, 'other-product'); moveBehindLink(join(root, NAME), to); return to; },
    'to a folder beside it': () => { const to = join(root, 'kept-by-hand'); moveBehindLink(join(root, NAME), to); return to; },
    'that is the skills folder': () => { const to = join(base, 'shared-skills'); moveBehindLink(root, to); return join(to, NAME); },
    'that is the agent\'s folder': () => { const to = join(base, 'shared-home'); moveBehindLink(join(home, '.claude'), to); return join(to, 'skills', NAME); },
  };
  function moveBehindLink(from, to) {
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true });
    symlinkSync(to, from, LINK);
  }
  it.each(Object.keys(LINKS))('★★★ a link %s is left, and so is what it points at', (which) => {
    install(NAME);
    const target = LINKS[which]();
    const { text, status } = run('--remove');
    expect(text).toMatch(refused(NAME));
    expect(text).toMatch(/is a link/u);
    expect(text).not.toMatch(/^removed/mu);
    expect(installed(NAME)).toBe(true);
    expect(existsSync(join(target, 'SKILL.md'))).toBe(true);
    expect(status).toBe(0);
  });

  it('★★★ a link inside a copy is left, and so is what it points at', () => {
    install(NAME);
    const outside = join(base, 'notes');
    mkdirSync(outside);
    writeFileSync(join(outside, 'mine.md'), 'mine\n');
    symlinkSync(outside, join(root, NAME, 'notes'), LINK);
    expect(run('--remove').text).toMatch(refused(NAME));
    expect(readFileSync(join(outside, 'mine.md'), 'utf8')).toBe('mine\n');
  });

  it('★★★ without --remove it names both kinds, removes neither and says there is work left', () => {
    install(NAME);
    install('graph-dashboard');
    writeFileSync(join(root, 'graph-dashboard', 'my-notes.md'), 'mine\n');
    const { text, status } = run();
    expect(text).toMatch(refused('graph-dashboard'));
    expect(text).toMatch(/^ours .*graph-guide: equals a version/mu);
    expect(status).toBe(1);
    expect([installed(NAME), installed('graph-dashboard')]).toEqual([true, true]);
  });
});
