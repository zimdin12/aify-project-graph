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

const io = vi.hoisted(() => ({ root: null, fault: null, reads: 0, failures: 0, starts: 0 }));
function fail() {
  io.failures++;
  throw Object.assign(new Error('fixture could not read the requested data'), { code: 'EACCES' });
}

vi.mock('node:child_process', async (original) => {
  const child = await original();
  return {
    ...child,
    execFileSync: (command, args, ...options) => {
      if (command === 'git' && args[0] === '-C' && args[1] === io.root) {
        io.starts++;
        const metadata = args.includes('ls-tree');
        if (metadata && io.fault === 'metadata') fail();
        if (metadata && io.fault === 'malformed') return 'not a tree record';
        if (args.includes('cat-file') && !args.includes('--batch-check')) {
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
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, path), 'export function a() { return 1; }\n');
    await gitAsync('init', '-q');
    await gitAsync('add', '--all');
    const commit = () => {
      git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'presence fixture');
      return git('rev-parse', 'HEAD');
    };
    await gitAsync('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'presence fixture');
    const head = await gitAsync('rev-parse', 'HEAD');
    check({ root, commit, git, head, remove: () => rmSync(join(root, path)) });
  } finally {
    Object.assign(io, { root: null, fault: null, reads: 0, failures: 0, starts: 0 });
    rmSync(root, { recursive: true, force: true });
  }
}

it('a metadata fault on a known path withholds gone and content reads', async () => {
  await withRepo(({ root, head }) => {
    const deps = makeInstruments(root, { at: head });
    const resolveItem = (x) => resolveAnchor({ item: x, deps });
    const ask = (call) => answerRequest({ request: { call, args: { anchors: [anchor] } }, resolveItem, head });
    expect(resolveItem(item).row.status).toBe('restamp');
    io.fault = 'metadata';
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

it('a content read failure after presence still reads unwatched', async () => {
  await withRepo(({ root, head }) => {
    const deps = makeInstruments(root, { at: head });
    const resolve = () => resolveAnchor({ item, deps });
    expect(resolve().row.status).toBe('restamp');
    io.fault = 'blob';
    expect(resolve()).toMatchObject({ kind: 'unwatched', row: { reasonCode: 'unparseable' } });
    expect(io.failures).toBe(1);
  });
});

it('an actual deletion is gone in the new commit, not the old commit', async () => {
  await withRepo(({ root, head, remove, git, commit }) => {
    const resolve = (at) => resolveAnchor({ item, deps: makeInstruments(root, { at }) });
    expect(resolve(head).row.status).toBe('restamp');
    remove();
    git('add', '--all');
    const deleted = commit();
    expect(resolve(deleted).row.status).toBe('gone');
    expect(resolve(head).row.status).toBe('restamp');
  });
});

it('a literal committed path does not fall through to gone on an unknown revision', async () => {
  await withRepo(({ root, head }) => {
    const resolve = (at) => resolveAnchor({ item, deps: makeInstruments(root, { at }) });
    expect(resolve(head).row.status).toBe('restamp');
    expect(resolve('0'.repeat(head.length))).toMatchObject(unreadable);
  });
});

it('malformed Git metadata cannot prove absence at a verified commit', async () => {
  await withRepo(({ root, head }) => {
    const resolve = () => resolveAnchor({ item, deps: makeInstruments(root, { at: head }) });
    expect(resolve().row.status).toBe('restamp');
    io.fault = 'malformed';
    expect(resolve()).toMatchObject(unreadable);
  });
});

it.each(['.', './', '/'])('%j names no file and cannot establish deletion', async (emptyPath) => {
  await withRepo(({ root, head }) => {
    const deps = makeInstruments(root, { at: head });
    expect(resolveAnchor({ item, deps }).row.status).toBe('restamp');
    const invalid = { ...item, anchor: { ...anchor, path: emptyPath } };
    expect(resolveAnchor({ item: invalid, deps })).toMatchObject(unreadable);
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
    expect(resolveAnchor({ item, deps }).row.status).toBe('restamp');
    const path = 'src/';
    const rows = git('--literal-pathspecs', 'ls-tree', '-z', '--full-tree', head, '--', path);
    expect(rows.split('\0').filter(Boolean)).toHaveLength(count);
    const directory = { ...item, anchor: { ...anchor, path } };
    io.reads = 0;
    expect(resolveAnchor({ item: directory, deps })).toMatchObject(unreadable);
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
  await withRepo(({ root, head }) => {
    const deps = { ...makeInstruments(root, { at: head }), isPresent: () => value, readSource: vi.fn() };
    expect(resolveAnchor({ item, deps })).toMatchObject(unreadable);
    expect(deps.readSource).toHaveBeenCalledTimes(0);
  });
});

// ── The sweep's reader: every path named up front.

it('reading a set of paths starts the same few git processes however many there are, and answers as one-at-a-time does', async () => {
  await withRepo(({ root, git, commit }) => {
    for (let i = 0; i < 12; i += 1) writeFileSync(join(root, 'src', `f${i}.js`), `export function f${i}() {}\n`);
    writeFileSync(join(root, 'empty.txt'), '');
    writeFileSync(join(root, 'notes.txt'), 'two\r\nlines, no newline at the end');
    git('add', '--all');
    const head = commit();
    const paths = [path, 'empty.txt', 'notes.txt', 'src/none.js', 'src', ...Array.from({ length: 12 }, (_, i) => `src/f${i}.js`)];
    const read = (deps) => paths.map((p) => resolveAnchor({ item: { ...item, anchor: { ...anchor, path: p } }, deps }));
    io.starts = 0;
    makeInstruments(root, { at: head, paths: paths.slice(0, 1) });
    expect(io.starts, 'one path').toBe(4);
    io.starts = 0;
    const together = read(makeInstruments(root, { at: head, paths }));
    expect(io.starts, 'every path, read and resolved').toBe(4);
    expect(together).toEqual(read(makeInstruments(root, { at: head })));
    expect(io.starts, 'CONTROL: one at a time costs more').toBeGreaterThan(20);
    const statuses = together.map((r) => r.row.status ?? r.row.reasonCode);
    expect(statuses).toEqual(['restamp', 'restamp', 'restamp', 'gone', 'source_unreadable', ...Array(12).fill('restamp')]);
  });
});

it.each(['metadata', 'malformed', 'blob'])('a git fault (%s) while reading a set stops the run instead of judging each anchor', async (fault) => {
  await withRepo(({ root, head }) => {
    expect(() => makeInstruments(root, { at: head, paths: [path] })).not.toThrow();
    io.fault = fault;
    expect(() => makeInstruments(root, { at: head, paths: [path] })).toThrow();
  });
});

it('a file over the size cap is refused by its size, and its bytes are never read', async () => {
  await withRepo(({ root, git, commit }) => {
    writeFileSync(join(root, 'big.txt'), 'x'.repeat(1_000_001));
    writeFileSync(join(root, 'fits.txt'), 'x'.repeat(1_000_000));
    git('add', '--all');
    const head = commit();
    const read = (p, paths) => resolveAnchor({
      item: { ...item, anchor: { ...anchor, path: p } }, deps: makeInstruments(root, { at: head, paths }),
    });
    expect(read('fits.txt', ['fits.txt', 'big.txt']).row.status).toBe('restamp');
    io.reads = 0;
    expect(read('big.txt', ['big.txt'])).toMatchObject({ kind: 'unwatched', row: { reasonCode: 'too_large' } });
    expect(io.reads).toBe(0);
  });
});

it.each([undefined, ['a[1].js']])('paths are relative to the folder given, even inside a larger repository (%j)', async (paths) => {
  await withRepo(({ root, head }) => {
    io.root = join(root, 'src');
    const deps = makeInstruments(join(root, 'src'), { at: head, paths });
    const at = (p) => resolveAnchor({ item: { ...item, anchor: { ...anchor, path: p } }, deps }).row.status;
    expect(at('a[1].js')).toBe('restamp');
    expect(at(path)).toBe('gone');
  });
});
