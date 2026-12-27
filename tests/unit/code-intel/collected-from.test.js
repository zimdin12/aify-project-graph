// A collection says what it was made of: its commit, and what differed from that commit then. It holds while nothing that
// can change its links differs from that, whoever changed it and whether or not it was committed.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canChangeBinding, collectionsWithStanding, recordingUncommitted } from '../../../mcp/stdio/code-intel/collected-from.js';
import { EXTENSION_ROWS } from '../../../mcp/stdio/language-registry.js';
import { getDirtyFileEntriesSync, getHeadCommitSync } from '../../../mcp/stdio/freshness/git.js';

let repo;
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const write = (path, text) => { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text); };
const commit = () => { git('add', '-A'); git('commit', '-qm', 'x'); };
const collect = async (during = () => {}, more = {}) => {
  const made = await recordingUncommitted({ projectRoot: repo, language: 'python' }, async () => {
    const session = { indexedCommit: getHeadCommitSync(repo) };
    during();
    return { session };
  });
  return { provider: 'pyright', language: 'python', freshnessValue: '', ...made.session, ...more };
};
const hold = (...collections) => collectionsWithStanding(collections, {
  repoRoot: repo, commit: getHeadCommitSync(repo), dirtyEntries: getDirtyFileEntriesSync(repo),
}).map(({ holds }) => holds);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'apg-made-of-'));
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'core.autocrlf', 'false');
  write('a.py', 'a = 1\n'); write('b.py', 'b = 1\n'); commit();
});
afterEach(() => { try { rmSync(repo, { recursive: true, force: true }); } catch { /* win lock */ } });

it('★★★ made in the middle of an edit, it holds after that edit is committed, and not after it is taken back', async () => {
  write('a.py', 'a = 2\n');
  const made = await collect();
  expect(hold(made)).toEqual([true]);
  commit();
  expect(hold(made), 'the same text, committed').toEqual([true]);
  write('a.py', 'a = 1\n');
  expect(hold(made), 'the text from before the edit').toEqual([false]);
});

it('★★★ a file edited while the server was reading leaves it without a claim, whichever text comes later', async () => {
  const made = await collect(() => write('a.py', 'a = 2\n'));
  expect(hold(made)).toEqual([false]);
  git('checkout', '-q', '--', 'a.py');
  expect(hold(made)).toEqual([false]);
});

it('★★ a commit made while the server was reading does the same', async () => {
  const made = await collect(() => { write('a.py', 'a = 2\n'); commit(); });
  expect(made.uncommitted).toBeUndefined();
  expect(hold(made)).toEqual([false]);
});

it('★★ one that never recorded what it was made of does not hold', async () => {
  expect(hold(await collect(), await collect(undefined, { uncommitted: null }))).toEqual([true, false]);
});

it('★★ one made with other settings than the newest of its server does not hold', async () => {
  expect(hold(await collect(undefined, { freshnessValue: 'old' }), await collect(undefined, { provider: 'other' }), await collect(undefined, { freshnessValue: 'new' })))
    .toEqual([false, true, true]);
});

it('★★ files git does not track count when they are code of the language or a configuration', async () => {
  const made = await collect();
  write('run.log', 'x'); write('build/out.bin', 'x'); write('notes.md', 'x'); write('other.ts', 'x');
  expect(hold(made)).toEqual([true]);
  write('pyrightconfig.json', '{}');
  expect(hold(made)).toEqual([false]);
});

it('★★ a language nobody knows is touched by all code', () => {
  expect(['python', 'cpp', 'unknown'].map((language) => canChangeBinding('a.py', language))).toEqual([true, false, true]);
});

it('★★★ every kind of C++ file touches C++, and every file of a language touches the server that reads that language', () => {
  const none = EXTENSION_ROWS.filter((row) => row.cppRole && ![false, true].every((untracked) => canChangeBinding(`src/mode${row.ext}`, 'cpp', { untracked }))).map((row) => row.ext);
  expect(none).toEqual([]);
  const wrong = EXTENSION_ROWS.filter((row) => row.lsp).filter((row) => ['cpp', 'typescript', 'python'].some((server) => canChangeBinding(`a${row.ext}`, server) !== (row.lsp === server)));
  expect(wrong).toEqual([]);
});

it('★★ C++ can include any text, and projects configure in text files', () => {
  expect(['shared.glsl', 'CMakeLists.txt', 'compile_flags.txt', 'README.md'].map((path) => canChangeBinding(path, 'cpp'))).toEqual([true, true, true, false]);
  expect(['shared.glsl', 'compile_flags.txt', 'notes.txt'].map((path) => canChangeBinding(path, 'cpp', { untracked: true }))).toEqual([false, true, false]);
  expect(canChangeBinding('shared.glsl', 'python')).toBe(false);
});

it('★★★ an uncommitted edit counts in a folder the graph leaves out as well', async () => {
  write('node_modules/lib/c.py', 'c = 1\n'); git('add', '-Af'); git('commit', '-qm', 'x');
  const made = await collect();
  expect(hold(made)).toEqual([true]);
  write('node_modules/lib/c.py', 'c = 2\n');
  expect(getDirtyFileEntriesSync(repo), 'precondition: the scan of the graph does not see it').toEqual([]);
  expect(hold(made)).toEqual([false]);
});
