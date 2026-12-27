// Each setup of clangd has its own index. Shared, a session with other include paths or flags fills it with answers that
// look complete: on a real project 1 use of 10, ready, for months. The real clangd is in
// tests/integration/code-intel/clangd-index-setup-real.test.js.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareCompileDb } from '../../../mcp/stdio/code-intel/compile-db.js';
import { buildClangdSpawn } from '../../../mcp/stdio/code-intel/resolve-clangd.js';

let dir;
let clangd;
const codeIntelDir = () => path.join(dir, '.aify-graph', 'code-intel');
const entry = (file, flags = '-DENABLE=0', directory = '/r/build') => ({ directory, file: `/r/${file}`, command: `clang++ ${flags} -o ${file}.o -MD -MT ${file}.o -MF ${file}.d -c /r/${file}` });
const TWO = [entry('a.cpp'), entry('b.cpp')];
const inRepo = (name, text) => { fs.mkdirSync(path.join(dir, 'src'), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
const RESPONSE = () => [{ directory: dir, file: 'src/a.cpp', command: 'clang++ "@f.rsp" -c src/a.cpp' }];
const A = ['/msvc/include', '/sdk/include'].join(path.delimiter);
/** The folder clangd is started with for one question, as the live verbs and a collection start it. */
const start = (entries = TWO, env = { INCLUDE: A }) => {
  fs.mkdirSync(codeIntelDir(), { recursive: true });
  return folderOf({ found: true, normalizedDir: codeIntelDir(), normalizedText: JSON.stringify(entries) }, env);
};
const folderOf = (compileDb, env = { INCLUDE: A }) => {
  const { args } = buildClangdSpawn({ compileDb, env, detect: () => ({ available: false }) });
  return args.find((arg) => arg.startsWith('--compile-commands-dir=')).slice('--compile-commands-dir='.length);
};
const database = (folder) => JSON.parse(fs.readFileSync(path.join(folder, 'compile_commands.json'), 'utf8'));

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
    ['the two commands of one file in another order', () => start([entry('a.cpp', '-DENABLE=1'), entry('a.cpp')]), () => start([entry('a.cpp'), entry('a.cpp', '-DENABLE=1')])],
    ['other flags under another spelling of the file', () => start([{ ...entry('a.cpp', '-DENABLE=1'), file: '../a.cpp' }, entry('b.cpp')])],
    ['another text in a response file', () => { inRepo('f.rsp', '@more.rsp'); inRepo('more.rsp', '-DENABLE'); return start(RESPONSE()); }, () => { inRepo('f.rsp', '@more.rsp'); inRepo('more.rsp', '-O1'); return start(RESPONSE()); }],
    ['another .clangd above a file', () => { inRepo('.clangd', 'CompileFlags: { Add: [-DENABLE] }'); return start(RESPONSE()); }, () => { inRepo('.clangd', 'CompileFlags: {}'); return start(RESPONSE()); }],
    ['the same .clangd in another place', () => { fs.rmSync(path.join(dir, 'src', '.clangd')); inRepo('.clangd', 'If: { PathMatch: a.cpp }'); return start(RESPONSE()); }, () => { inRepo('src/.clangd', 'If: { PathMatch: a.cpp }'); fs.rmSync(path.join(dir, '.clangd'), { force: true }); return start(RESPONSE()); }],
    ['another working directory', () => start(TWO.map((e) => ({ ...e, directory: '/r/other' })))],
  ])('is another one with %s, and the first is still there afterwards', (name, change, before = start) => {
    const first = before();
    fs.writeFileSync(path.join(first, 'index'), 'built');
    expect(change()).not.toBe(first);
    if (name === 'another clangd') fs.writeFileSync(clangd, 'one');
    else expect(before(), 'going back finds the index again').toBe(first);
    expect(fs.existsSync(path.join(first, 'index'))).toBe(true);
  });

  it('gets the database this process prepared, also when another process has written the shared file since', () => {
    fs.writeFileSync(path.join(dir, 'compile_commands.json'), JSON.stringify([{ directory: dir, file: path.join(dir, 'a.cpp'), command: 'clang++ -DMINE -c a.cpp' }]));
    const mine = prepareCompileDb({ projectRoot: dir });
    fs.writeFileSync(mine.normalizedPath, JSON.stringify([{ directory: dir, file: path.join(dir, 'a.cpp'), command: 'clang++ -DTHEIRS -c a.cpp' }]));
    expect(JSON.stringify(database(folderOf(mine)))).toContain('-DMINE');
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

  it('is never one that is there with its list of commands lost: the index in it is of unknown commands', () => {
    const first = start();
    fs.rmSync(path.join(first, 'commands.json'));
    const second = start();
    expect(second).not.toBe(first);
    expect(start()).toBe(second);
  });

  it('does not depend on how an include path is spelled', () => {
    const first = start(TWO, { INCLUDE: A });
    expect(start(TWO, { INCLUDE: `${A}${path.delimiter}` })).toBe(first);
    if (process.platform === 'win32') expect(start(TWO, { INCLUDE: '\\MSVC\\include\\;/sdk/include' })).toBe(first);
  });
});
