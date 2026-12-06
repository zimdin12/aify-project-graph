import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { exec } from '../../helpers/run-async.js';
import { resolveAnchor, splitBatch } from '../../../scripts/lib/anchor-resolver.mjs';
import { answerRequest } from '../../../scripts/lib/provider-requests.mjs';
import { makeInstruments } from '../../../scripts/lib/provider-runtime.mjs';
import { planReconfirm } from '../../../scripts/lib/reconfirm-plan.mjs';

const io = vi.hoisted(() => ({ root: null, dir: null, file: null, fault: null, reads: 0, failures: 0 }));
function fail() {
  io.failures++;
  throw Object.assign(new Error('fixture could not read the requested data'), { code: 'EACCES' });
}

vi.mock('node:fs', async (original) => {
  const fs = await original();
  return {
    ...fs,
    readdirSync: (path, ...args) => {
      if (io.fault === 'directory' && path === io.dir) fail();
      return fs.readdirSync(path, ...args);
    },
    readFileSync: (path, ...args) => {
      if (path === io.file) {
        io.reads++;
        if (io.fault === 'file') fail();
      }
      return fs.readFileSync(path, ...args);
    },
  };
});

vi.mock('node:child_process', async (original) => {
  const child = await original();
  return {
    ...child,
    execFileSync: (command, args, ...options) => {
      if (command === 'git' && args[0] === '-C' && args[1] === io.root) {
        const metadata = args.includes('ls-tree') || args.includes('-t');
        if (metadata && io.fault === 'metadata') fail();
        if (metadata && io.fault === 'malformed') return 'not a tree record';
        if (args.includes('cat-file') && args.includes('blob')) {
          io.reads++;
          if (io.fault === 'blob') fail();
        }
      }
      return child.execFileSync(command, args, ...options);
    },
  };
});

const path = 'src/a[1].js';
const anchor = { kind: 'file', path, name: 'a[1].js' };
const item = { anchor, watchId: 'one', stamp: null };
const unreadable = { kind: 'unwatched', row: { reasonCode: 'source_unreadable' } };

// The fixture's own git calls are awaited (#10): built synchronously for each of this file's cases, they held a
// unit-tier worker unresponsive for about 20 s. The checks themselves still drive the synchronous product code.
async function withRepo(check) {
  const root = mkdtempSync(join(tmpdir(), 'apg-presence-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const gitAsync = async (...args) => (await exec('git', ['-C', root, ...args], { encoding: 'utf8' })).trim();
  try {
    io.root = root;
    io.dir = join(root, 'src');
    io.file = join(root, path);
    mkdirSync(io.dir);
    writeFileSync(io.file, 'export function a() { return 1; }\n');
    await gitAsync('init', '-q');
    await gitAsync('add', '--all');
    const commit = () => {
      git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'presence fixture');
      return git('rev-parse', 'HEAD');
    };
    await gitAsync('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'presence fixture');
    const head = await gitAsync('rev-parse', 'HEAD');
    check({ root, commit, git, head, remove: () => rmSync(io.file) });
  } finally {
    Object.assign(io, { root: null, dir: null, file: null, fault: null, reads: 0, failures: 0 });
    rmSync(root, { recursive: true, force: true });
  }
}

const sources = [
  ['working tree', ({ root }) => makeInstruments(root), 'directory', 'file'],
  ['commit', ({ root, head }) => makeInstruments(root, { at: head }), 'metadata', 'blob'],
];

it.each(sources)('%s: a metadata fault on a known path withholds gone and content reads', async (_label, instruments, fault) => {
  await withRepo((fixture) => {
    const { root, head } = fixture;
    const deps = instruments(fixture);
    const resolveItem = (x) => resolveAnchor({ repoRoot: root, item: x, deps });
    const ask = (call) => answerRequest({ request: { call, args: { anchors: [anchor] } }, resolveItem, head });
    expect(resolveItem(item).row.status).toBe('restamp');
    io.fault = fault;
    io.reads = 0;
    const result = resolveItem(item);
    expect(io.failures).toBe(1);
    expect(result).toMatchObject(unreadable);
    expect(ask('resolve').value.results).toEqual([{ anchor, status: 'unwatched', reasonCode: 'source_unreadable' }]);
    expect(ask('stamp').value.stamps).toEqual([{ anchor, refused: 'source_unreadable', reason: expect.any(String) }]);
    expect(planReconfirm(result, { head })).toMatchObject({ ok: false, refusal: 'unwatched' });
    expect(splitBatch([result], [item.watchId])).toMatchObject({ complete: true, results: [], unwatched: [{ watchId: 'one' }] });
    expect(io.reads).toBe(0);
  });
});

it.each(sources)('%s: a content read failure after presence still reads unwatched', async (_label, instruments, _metadata, fault) => {
  await withRepo((fixture) => {
    const { root } = fixture;
    const deps = instruments(fixture);
    const resolve = () => resolveAnchor({ repoRoot: root, item, deps });
    expect(resolve().row.status).toBe('restamp');
    io.fault = fault;
    expect(resolve()).toMatchObject({ kind: 'unwatched', row: { reasonCode: 'unparseable' } });
    expect(io.failures).toBe(1);
  });
});

it('an actual deletion is gone in the working tree and the new commit, not the old commit', async () => {
  await withRepo(({ root, head, remove, git, commit }) => {
    const resolve = (at) => resolveAnchor({ repoRoot: root, item, deps: makeInstruments(root, { at }) });
    expect(resolve(head).row.status).toBe('restamp');
    remove();
    git('add', '--all');
    const deleted = commit();
    expect(resolve().row.status).toBe('gone');
    expect(resolve(deleted).row.status).toBe('gone');
    expect(resolve(head).row.status).toBe('restamp');
  });
});

it('a literal committed path does not fall through to gone on an unknown revision', async () => {
  await withRepo(({ root, head }) => {
    const resolve = (at) => resolveAnchor({ repoRoot: root, item, deps: makeInstruments(root, { at }) });
    expect(resolve(head).row.status).toBe('restamp');
    expect(resolve('0'.repeat(head.length))).toMatchObject(unreadable);
  });
});

it('malformed Git metadata cannot prove absence at a verified commit', async () => {
  await withRepo(({ root, head }) => {
    const resolve = () => resolveAnchor({ repoRoot: root, item, deps: makeInstruments(root, { at: head }) });
    expect(resolve().row.status).toBe('restamp');
    io.fault = 'malformed';
    expect(resolve()).toMatchObject(unreadable);
  });
});

it.each(['.', './', '/'])('working tree: %j names no file and cannot establish deletion', async (emptyPath) => {
  await withRepo(({ root }) => {
    const deps = makeInstruments(root);
    expect(resolveAnchor({ repoRoot: root, item, deps }).row.status).toBe('restamp');
    const invalid = { ...item, anchor: { ...anchor, path: emptyPath } };
    expect(resolveAnchor({ repoRoot: root, item: invalid, deps })).toMatchObject(unreadable);
  });
});

it.each([1, 2])('commit: trailing slash cannot turn %i child row(s) into a file match', async (count) => {
  await withRepo(({ root, head, git, commit }) => {
    if (count === 2) {
      writeFileSync(join(root, 'src', 'second.js'), 'export function b() {}\n');
      git('add', '--all');
      head = commit();
    }
    const deps = makeInstruments(root, { at: head });
    expect(resolveAnchor({ repoRoot: root, item, deps }).row.status).toBe('restamp');
    const path = 'src/';
    const rows = git('--literal-pathspecs', 'ls-tree', '-z', '--full-tree', head, '--', path);
    expect(rows.split('\0').filter(Boolean)).toHaveLength(count);
    const directory = { ...item, anchor: { ...anchor, path } };
    io.reads = 0;
    expect(resolveAnchor({ repoRoot: root, item: directory, deps })).toMatchObject(unreadable);
    expect(io.reads).toBe(0);
  });
});

it('presence and content stay pinned to the same commit when the named ref moves', async () => {
  await withRepo(({ root, remove, git, commit }) => {
    const pinned = makeInstruments(root, { at: 'HEAD' });
    expect(pinned.isPresent(path)).toBe(true);
    remove();
    git('add', '--all');
    const next = commit();
    expect(makeInstruments(root, { at: next }).isPresent(path)).toBe(false);
    expect(pinned.readSource(path)).toContain('return 1;');
  });
});

it.each([undefined, null, 0, 'absent'])('an invalid presence verdict (%s) cannot establish deletion', async (value) => {
  await withRepo(({ root }) => {
    const deps = { ...makeInstruments(root), isPresent: () => value, readSource: vi.fn() };
    expect(resolveAnchor({ repoRoot: root, item, deps })).toMatchObject(unreadable);
    expect(deps.readSource).toHaveBeenCalledTimes(0);
  });
});
