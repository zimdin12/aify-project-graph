// Only the commit that the full suite passed on reaches main. The real script runs in a scratch repository whose remote
// is a bare repository beside it, so a wrong push shows there and nowhere else.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearVerdict, writeVerdict } from '../../../scripts/lib/suite-verdict.mjs';

const SCRIPTS = fileURLToPath(new URL('../../../scripts/', import.meta.url));
let base; let repo; let first; let tested;
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const commit = (text) => { writeFileSync(join(repo, 'a.txt'), text); git('add', '-A'); git('commit', '-qm', text); return git('rev-parse', 'HEAD'); };
const push = (...args) => spawnSync(process.execPath, [join(repo, 'scripts', 'gated-push.mjs'), ...args], { encoding: 'utf8' });
const remote = () => git('ls-remote', 'origin').split('\n').map((line) => line.split('\t'));

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'apg-gated-push-'));
  repo = join(base, 'repo');
  mkdirSync(join(repo, 'scripts', 'lib'), { recursive: true });
  for (const file of ['gated-push.mjs', 'lib/suite-verdict.mjs']) cpSync(join(SCRIPTS, file), join(repo, 'scripts', file));
  writeFileSync(join(repo, '.gitignore'), '.tmp/\n');
  git('init', '-q', '-b', 'main');
  first = commit('one');
  git('init', '-q', '--bare', '-b', 'main', join(base, 'remote.git'));
  git('remote', 'add', 'origin', join(base, 'remote.git'));
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', '-b', 'topic');
  tested = commit('two');
});
afterEach(() => { rmSync(base, { recursive: true, force: true, maxRetries: 3 }); });

it('pushes the tested commit to main, also when local main is another one, and nothing else', () => {
  git('checkout', '-q', 'main');
  commit('never tested');
  git('checkout', '-q', 'topic');
  writeVerdict(repo, { commit: tested, exit: 0 });

  expect(push('--check').status).toBe(0);
  expect(remote(), '--check pushes nothing').toEqual([[first, 'HEAD'], [first, 'refs/heads/main']]);

  expect(push().status).toBe(0);
  expect(remote()).toEqual([[tested, 'HEAD'], [tested, 'refs/heads/main']]);
});

it.each([
  ['no run finished', () => clearVerdict(repo), 'no full test run'],
  ['the verdict cannot be read', () => writeFileSync(join(repo, '.tmp', 'suite', 'verdict.json'), '{"commit":'), 'no full test run'],
  ['the run failed', () => writeVerdict(repo, { commit: tested, exit: 1 }), 'failed (exit 1)'],
  ['the run has no exit code', () => writeVerdict(repo, { commit: tested }), 'failed'],
  ['a commit came after it', () => commit('three'), 'the full test run was on'],
  ['an earlier commit is checked out', () => git('checkout', '-q', first), 'the full test run was on'],
])('refuses, with and without --check, when %s', (_, change, reason) => {
  writeVerdict(repo, { commit: tested, exit: 0 });
  expect(push('--check').status, 'control: it passes before').toBe(0);
  change();
  for (const args of [['--check'], []]) {
    const { status, stderr } = push(...args);
    expect(status).toBe(2);
    expect(stderr).toContain(reason);
  }
  expect(remote()).toEqual([[first, 'HEAD'], [first, 'refs/heads/main']]);
});

it('refuses to push anything it is told to', () => {
  writeVerdict(repo, { commit: tested, exit: 0 });
  for (const args of [['origin', 'main'], ['--check', 'main'], ['--force']]) expect(push(...args).status, args.join(' ')).toBe(2);
  expect(remote()).toEqual([[first, 'HEAD'], [first, 'refs/heads/main']]);
});
