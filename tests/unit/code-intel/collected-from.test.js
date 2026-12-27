// A collection says what it was made of: its commit, and what differed from that commit then. It holds while nothing git can
// see but Markdown differs from that, whoever changed it and whether or not it was committed.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectionsWithStanding, recordingUncommitted } from '../../../mcp/stdio/code-intel/collected-from.js';
import { getDirtyFileEntriesSync, getHeadCommitSync } from '../../../mcp/stdio/freshness/git.js';

let repo;
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const write = (path, text) => { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text); };
const commit = () => { git('add', '-Af'); git('commit', '-qm', 'x'); };
const collect = async (during = () => {}, more = {}) => {
  const made = await recordingUncommitted(repo, async () => {
    const session = { indexedCommit: getHeadCommitSync(repo) };
    during();
    return { session };
  });
  return { provider: 'pyright', freshnessValue: '', ...made.session, ...more };
};
const hold = (...collections) => collectionsWithStanding(collections, { repoRoot: repo, commit: getHeadCommitSync(repo) }).map(({ holds }) => holds);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'apg-made-of-'));
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'core.autocrlf', 'false');
  write('.gitignore', '*.log\n'); write('a.py', 'a = 1\n'); write('b.py', 'b = 1\n'); commit();
});
afterEach(() => { try { rmSync(repo, { recursive: true, force: true }); } catch { /* win lock */ } });

// The folders are ones the graph leaves out, and the kinds are ones no server is asked about: a compiler reads them all.
it.each(['src/mode.h', 'build/mode.h', 'vendor/mode.inc', 'src/mode.glsl', 'node_modules/lib/c.py', 'CMakeLists.txt', '.clangd', 'name with ü.txt'])(
  '★★★ %s counts, whether git tracks it, and whether the edit is committed', async (path) => {
    write(path, 'one\n');
    const untracked = await collect();
    expect(hold(untracked), 'nothing changed').toEqual([true]);
    write(path, 'two\n');
    expect(hold(untracked), 'edited while untracked').toEqual([false]);
    commit();
    const tracked = await collect();
    expect(hold(tracked)).toEqual([true]);
    write(path, 'three\n');
    expect(hold(tracked), 'edited').toEqual([false]);
    commit();
    expect(hold(tracked), 'committed').toEqual([false]);
  });

it('★★★ Markdown, what git ignores and our own folder do not count', async () => {
  const made = await collect();
  write('README.md', 'x'); write('run.log', 'x'); write('.aify-graph/graph.sqlite', 'x');
  expect(hold(made)).toEqual([true]);
  git('add', 'README.md'); git('commit', '-qm', 'x');
  expect(hold(made)).toEqual([true]);
  write('new.txt', 'x');
  expect(hold(made), 'a new file of any other kind does').toEqual([false]);
});

it('★★★ made in the middle of an edit, it holds after that edit is committed, and not after it is taken back', async () => {
  write('a.py', 'a = 2\n');
  const made = await collect();
  expect(hold(made)).toEqual([true]);
  commit();
  expect(hold(made), 'the same text, committed').toEqual([true]);
  write('a.py', 'a = 1\n');
  expect(hold(made), 'the text from before the edit').toEqual([false]);
});

it('★★★ taken back without a commit, the text from before the edit is not what the server read', async () => {
  write('a.py', 'a = 2\n');
  const made = await collect();
  git('checkout', '-q', '--', 'a.py');
  expect(getDirtyFileEntriesSync(repo), 'precondition: nothing differs from HEAD').toEqual([]);
  expect(hold(made)).toEqual([false]);
});

it('★★★ a file edited while the server was reading leaves it without a claim, whichever text comes later', async () => {
  const made = await collect(() => write('a.py', 'a = 2\n'));
  expect(hold(made)).toEqual([false]);
  git('checkout', '-q', '--', 'a.py');
  expect(hold(made)).toEqual([false]);
});

it('★★★ so does an edit that was taken back while the server was reading', async () => {
  write('a.py', 'a = 2\n');
  const made = await collect(() => git('checkout', '-q', '--', 'a.py'));
  write('a.py', 'a = 2\n');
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

it('★★ beside more uncommitted files than a refresh can read it does not hold', async () => {
  const made = await collect();
  mkdirSync(join(repo, 'out'));
  for (let i = 0; i < 5_001; i += 1) writeFileSync(join(repo, 'out', `${i}.o`), '');
  const beside = await collect();
  expect(beside.uncommitted).toBeUndefined();
  expect(hold(made, beside)).toEqual([false, false]);
}, 60_000);

it('★★ one made at a commit that is gone does not hold', async () => {
  expect(hold(await collect(undefined, { indexedCommit: 'f'.repeat(40) }))).toEqual([false]);
});

it('★★ one made with other settings than the newest of its server does not hold', async () => {
  expect(hold(await collect(undefined, { freshnessValue: 'old' }), await collect(undefined, { provider: 'other' }), await collect(undefined, { freshnessValue: 'new' })))
    .toEqual([false, true, true]);
});
