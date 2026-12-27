// Each setup of clangd has its own index. Shared, a session with other include paths or flags fills it with answers that
// look complete: on a real project 1 use of 10, ready, for months. The real clangd is in
// tests/integration/code-intel/clangd-index-setup-real.test.js.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildClangdSpawn } from '../../../mcp/stdio/code-intel/resolve-clangd.js';

let dir;
let clangd;
const codeIntelDir = () => path.join(dir, '.aify-graph', 'code-intel');
const entry = (file, flags = '-DENABLE=0', directory = '/r/build') => ({ directory, file: `/r/${file}`, command: `clang++ ${flags} -o ${file}.o -MD -MT ${file}.o -MF ${file}.d -c /r/${file}` });
const TWO = [entry('a.cpp'), entry('b.cpp')];
const A = ['/msvc/include', '/sdk/include'].join(path.delimiter);
/** The folder clangd is started with for one question, as the live verbs and a collection start it. */
const start = (entries = TWO, env = { INCLUDE: A }) => {
  const normalizedPath = path.join(codeIntelDir(), 'compile_commands.json');
  fs.mkdirSync(codeIntelDir(), { recursive: true });
  fs.writeFileSync(normalizedPath, JSON.stringify(entries));
  const { args } = buildClangdSpawn({ compileDb: { found: true, normalizedDir: codeIntelDir(), normalizedPath }, env, detect: () => ({ available: false }) });
  return args.find((arg) => arg.startsWith('--compile-commands-dir=')).slice('--compile-commands-dir='.length);
};
const database = (folder) => JSON.parse(fs.readFileSync(path.join(folder, 'compile_commands.json'), 'utf8'));
const daysAgo = (file, days) => { const t = Date.now() / 1000 - days * 86_400; fs.utimesSync(file, t, t); };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-index-setup-'));
  clangd = path.join(dir, 'clangd.exe');
  fs.writeFileSync(clangd, 'one');
  vi.stubEnv('APG_CLANGD', clangd);
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('the folder clangd keeps its index in', () => {
  it('is the same for the same setup, and never the one that older versions share', () => {
    const first = start();
    expect(start()).toBe(first);
    expect(first).not.toBe(codeIntelDir());
    expect(database(first)).toEqual(TWO);
  });

  it.each([
    ['other include paths', () => start(TWO, { INCLUDE: '/elsewhere' })],
    ['the same include paths in another order', () => start(TWO, { INCLUDE: A.split(path.delimiter).reverse().join(path.delimiter) })],
    ['CPATH', () => start(TWO, { INCLUDE: A, CPATH: '/more' })],
    ['options in the environment', () => start(TWO, { INCLUDE: A, CL: '/DX' })],
    ['another clangd', () => { fs.writeFileSync(clangd, 'a newer one'); return start(); }],
    ['other flags for one file', () => start([entry('a.cpp', '-DENABLE=1'), entry('b.cpp')])],
    ['two files that swap their flags', () => start([entry('a.cpp', '-DENABLE=1'), entry('b.cpp', '-DENABLE=0')]), () => start([entry('a.cpp', '-DENABLE=0'), entry('b.cpp', '-DENABLE=1')])],
    ['another working directory', () => start(TWO.map((e) => ({ ...e, directory: '/r/other' })))],
  ])('is another one with %s, and the first is still there afterwards', (name, change, before = start) => {
    const first = before();
    fs.writeFileSync(path.join(first, 'index'), 'built');
    expect(change()).not.toBe(first);
    if (name === 'another clangd') fs.writeFileSync(clangd, 'one');
    else expect(before(), 'going back finds the index again').toBe(first);
    expect(fs.existsSync(path.join(first, 'index'))).toBe(true);
  });

  it('is kept when a file is added or removed, and gets the present database', () => {
    const first = start();
    const three = [...TWO, entry('c.cpp')];
    expect(start(three)).toBe(first);
    expect(database(first)).toEqual(three);
    expect(start([entry('a.cpp')])).toBe(first);
    expect(database(first)).toEqual([entry('a.cpp')]);
  });

  it('is another one when a file that was gone comes back with other flags', () => {
    const first = start();
    start([entry('a.cpp')]);
    expect(start([entry('a.cpp'), entry('b.cpp', '-DENABLE=1')])).not.toBe(first);
  });

  it('does not depend on how an include path is spelled', () => {
    const first = start(TWO, { INCLUDE: A });
    expect(start(TWO, { INCLUDE: `${A}${path.delimiter}` })).toBe(first);
    if (process.platform === 'win32') expect(start(TWO, { INCLUDE: '\\MSVC\\include\\;/sdk/include' })).toBe(first);
  });

  it('goes when nobody started with it for a month, and so does the index of older versions', () => {
    const [old, recent] = [start(TWO, { INCLUDE: '/old' }), start(TWO, { INCLUDE: '/recent' })];
    const shared = path.join(codeIntelDir(), '.cache', 'clangd', 'index');
    fs.mkdirSync(shared, { recursive: true });
    daysAgo(path.join(old, 'last-start.txt'), 31);
    daysAgo(path.join(recent, 'last-start.txt'), 29);
    daysAgo(shared, 29);
    start();
    expect([old, recent, shared].map((d) => fs.existsSync(d))).toEqual([false, true, true]);
    daysAgo(shared, 31);
    start();
    expect(fs.existsSync(shared)).toBe(false);
  });
});
