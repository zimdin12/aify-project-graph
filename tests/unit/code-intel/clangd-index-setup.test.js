// Each setup of clangd has its own index. Shared, a session with other include paths or flags fills it with answers that
// look complete: on a real project 1 use of 10, ready, for months. The real clangd is in
// tests/integration/code-intel/clangd-index-setup-real.test.js.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { prepareCompileDb } from '../../../mcp/stdio/code-intel/compile-db.js';
import { buildClangdSpawn } from '../../../mcp/stdio/code-intel/resolve-clangd.js';
import { recordedIncludes } from '../../../mcp/stdio/code-intel/index-parts.js';

let dir;
let clangd;
const codeIntelDir = () => path.join(dir, '.aify-graph', 'code-intel');
const entry = (file, flags = '-DENABLE=0', directory = '/r/build') => ({ directory, file: `/r/${file}`, command: `clang++ ${flags} -o ${file}.o -MD -MT ${file}.o -MF ${file}.d -c /r/${file}` });
const TWO = [entry('a.cpp'), entry('b.cpp')];
const inRepo = (name, text) => { fs.mkdirSync(path.join(dir, 'src'), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
const RESPONSE = () => [{ directory: dir, file: 'src/a.cpp', command: 'clang++ "@f.rsp" -c src/a.cpp' }];
const A = ['/msvc/include', '/sdk/include'].join(path.delimiter);
/** The folder clangd is started with for one question, as the live verbs and a collection start it. */
const start = (entries = TWO, env = { INCLUDE: A }) => folderOf(databaseOf(entries), env);
const databaseOf = (entries) => {
  fs.mkdirSync(codeIntelDir(), { recursive: true });
  return { found: true, normalizedDir: codeIntelDir(), normalizedText: JSON.stringify(entries) };
};
const taken = [];
/** Take a folder as a clangd that goes on. */
const hold = ({ compileDb = databaseOf(TWO), env = { INCLUDE: A } } = {}) => {
  const { args, folder } = buildClangdSpawn({ projectRoot: dir, compileDb, env, detect: () => ({ available: false }) });
  expect(args).toContain(`--compile-commands-dir=${folder.dir}`);
  taken.push(folder);
  return folder;
};
/** The same for one that has ended. */
const folderOf = (compileDb, env) => { const folder = hold({ compileDb, env }); folder.release(); return folder.dir; };
const database = (folder) => JSON.parse(fs.readFileSync(path.join(folder, 'compile_commands.json'), 'utf8'));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-index-setup-'));
  clangd = path.join(dir, 'clangd.exe');
  fs.writeFileSync(clangd, 'one');
  vi.stubEnv('APG_CLANGD', clangd);
});
afterEach(() => { for (const folder of taken.splice(0)) folder.release(); vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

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

  it('takes a file back with other flags after it was gone: nothing in the index comes from the old ones', () => {
    const first = start();
    const part = path.join(first, '.cache', 'clangd', 'index', 'b.cpp.0123456789ABCDEF.idx');
    fs.mkdirSync(path.dirname(part), { recursive: true });
    fs.writeFileSync(part, '');
    start([entry('a.cpp')]);
    expect(fs.existsSync(part)).toBe(false);
    expect(start([entry('a.cpp'), entry('b.cpp', '-DENABLE=1')])).toBe(first);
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

describe('a folder in use', () => {
  const parts = (folder) => path.join(folder, '.cache', 'clangd', 'index');
  const part = (file) => `${file}.0123456789ABCDEF.idx`;
  /** Write a part for each file, as clangd does: it records what the file includes, here for a.cpp a header with a name of its own. */
  const build = (folder, ...files) => {
    fs.mkdirSync(parts(folder), { recursive: true });
    for (const file of files) fs.writeFileSync(path.join(parts(folder), part(file)), partOf(file === 'a.cpp' ? [file, 'mode.h'] : [file]));
  };
  /** A RIFF file of the strings and one record: flags, the number of the file's string, 8 bytes, and the numbers of its includes. */
  const partOf = (names, packed = false) => {
    const text = Buffer.from(names.map((name) => `file:///r/${name}\0`).join(''));
    const size = Buffer.alloc(4);
    size.writeUInt32LE(packed ? text.length : 0);
    const chunk = (id, body) => { const head = Buffer.alloc(8); head.write(id, 'latin1'); head.writeUInt32LE(body.length, 4); return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]); };
    const chunks = Buffer.concat([Buffer.from('CdIx'), chunk('stri', Buffer.concat([size, packed ? zlib.deflateSync(text) : text])), chunk('srcs', Buffer.from([1, 0, ...Array(8).fill(0), names.length - 1, ...names.slice(1).map((_, at) => at + 1)]))]);
    return chunk('RIFF', chunks);
  };
  const built = (folder) => fs.readdirSync(parts(folder)).map((name) => name.split('.0123')[0]).sort();
  /** Write these files into the project, and leave alone the ones that are the same. */
  const sources = (texts) => { for (const [name, text] of Object.entries(texts)) if (!fs.existsSync(path.join(dir, name)) || fs.readFileSync(path.join(dir, name), 'utf8') !== text) inRepo(name, text); };
  const ONE = { 'mode.h': 'off', 'a.cpp': '#include "mode.h"', 'b.cpp': '' };

  it('★★★ is nobody else\'s: a second start gets a copy of what is built, and the folder is free when the first has ended', () => {
    sources(ONE);
    const first = hold();
    build(first.dir, 'a.cpp', 'b.cpp');
    const second = hold();
    expect(second.dir).not.toBe(first.dir);
    expect(built(second.dir)).toEqual(['a.cpp', 'b.cpp']);
    first.release();
    expect(hold().dir).toBe(first.dir);
  });

  it('★★★ stays in use while the clangd of a killed process still runs', () => {
    const first = hold();
    first.release();
    first.servedBy(process.pid);
    expect(hold().dir).not.toBe(first.dir);
  });

  it('★★★ loses the parts that a change since its last start can reach, and no others', () => {
    sources(ONE);
    const first = folderOf(databaseOf(TWO));
    build(first, 'mode.h', 'a.cpp', 'b.cpp');
    sources(ONE);
    expect(folderOf(databaseOf(TWO)), 'CONTROL: nothing changed').toBe(first);
    expect(built(first)).toEqual(['a.cpp', 'b.cpp', 'mode.h']);
    sources({ ...ONE, 'mode.h': 'on' });
    expect(folderOf(databaseOf(TWO))).toBe(first);
    expect(built(first)).toEqual(['b.cpp']);
  });

  it('★★★ loses the part of a source that is out of the database while a header it includes changes', () => {
    const a = { directory: dir, file: 'a.cpp', command: 'clang++ -c a.cpp' };
    const b = { directory: dir, file: 'b.cpp', command: 'clang++ -c b.cpp' };
    sources(ONE);
    const first = folderOf(databaseOf([a, b]));
    build(first, 'a.cpp', 'b.cpp');
    sources({ ...ONE, 'mode.h': 'on' });
    folderOf(databaseOf([b]));
    sources({ ...ONE, 'mode.h': 'on' });
    expect(folderOf(databaseOf([a, b]))).toBe(first);
    expect(built(first)).toEqual(['b.cpp']);
  });

  it('★★★ gives a copy without them, and keeps its own', () => {
    sources(ONE);
    const first = hold();
    build(first.dir, 'a.cpp', 'b.cpp');
    sources({ ...ONE, 'mode.h': 'on' });
    const second = hold();
    expect(built(second.dir)).toEqual(['b.cpp']);
    expect(built(first.dir)).toEqual(['a.cpp', 'b.cpp']);
  });

  it.each([
    ['a relative include path', () => ({ command: 'clang++ -Ibuild -c a.cpp' })],
    ['a response file', () => { inRepo('f.rsp', '-I build/gen'); return { command: 'clang++ @f.rsp -c a.cpp' }; }],
    ['a .clangd file', () => { inRepo('.clangd', 'CompileFlags: { Add: [-Ibuild/gen] }'); return { command: 'clang++ -c a.cpp' }; }],
    ['the environment', () => ({ command: 'clang++ -c a.cpp' }), () => ({ CPATH: path.join(dir, 'build', 'gen') })],
    ['the include itself', () => { inRepo('a.cpp', '#include "build/gen/version.h"'); return { command: 'clang++ -c a.cpp' }; }],
  ])('looks at a header in an ignored folder that %s leads to, and not in other ones', (_, command, env = () => undefined) => {
    inRepo('a.cpp', '#include "version.h"');
    for (const folder of ['build/gen', 'build-other/gen']) { fs.mkdirSync(path.join(dir, folder), { recursive: true }); inRepo(`${folder}/version.h`, ''); }
    const { states } = hold({ compileDb: databaseOf([{ directory: dir, file: 'a.cpp', ...command() }]), env: env() });
    expect([...states.keys()].map((file) => path.relative(dir, file).replaceAll('\\', '/'))).toEqual(['a.cpp', 'build/gen/version.h']);
  });

  it('loses all of them when it is not known which files it was built with', () => {
    sources(ONE);
    const first = folderOf(databaseOf(TWO));
    build(first, 'a.cpp', 'b.cpp');
    fs.rmSync(path.join(first, 'files.json'));
    expect(folderOf(databaseOf(TWO))).toBe(first);
    expect(built(first)).toEqual([]);
  });

  it('loses all of them when clangd\'s record of what it included cannot be read', () => {
    sources(ONE);
    const first = folderOf(databaseOf(TWO));
    build(first, 'a.cpp', 'b.cpp');
    fs.writeFileSync(path.join(parts(first), part('b.cpp')), 'another format');
    sources({ ...ONE, 'mode.h': 'on' });
    folderOf(databaseOf(TWO));
    expect(built(first)).toEqual([]);
  });

  it('has the record of each part, packed or not', () => {
    const first = start();
    build(first, 'a.cpp', 'b.cpp');
    fs.writeFileSync(path.join(parts(first), part('c.cpp')), partOf(['c.cpp', 'one.h', 'two.h'], true));
    expect(recordedIncludes(first).map((pair) => JSON.stringify(pair).replaceAll('file:///r/', '')).sort()).toEqual(['["a.cpp",["mode.h"]]', '["c.cpp",["one.h","two.h"]]']);
  });

  it.each([
    ['-include', (header) => ({ command: `clang++ -include "${header}" -c a.cpp` })],
    ['-Xclang before each word', (header) => ({ arguments: ['clang++', '-Xclang', '-include', '-Xclang', header, '-c', 'a.cpp'] })],
    ['/FI', (header) => ({ command: `clang-cl "/FI${header}" -c a.cpp` })],
    ['a response file', (header) => { inRepo('f.rsp', `-include ${header}`); return { command: 'clang++ @f.rsp -c a.cpp' }; }],
    ['the environment', () => ({ command: 'clang-cl -c a.cpp' }), () => ({ INCLUDE: A, CL: '/FImode.h' })],
    ['a .clangd file', () => { inRepo('.clangd', 'CompileFlags: { Add: [-include, mode.h] }'); return { command: 'clang++ -c a.cpp' }; }],
  ])('loses all parts when the changed file is named by %s, because the files it is included in are not known', (_, command, env = () => undefined) => {
    const texts = { 'mode.h': 'off', 'a.cpp': '', 'b.cpp': '' };
    const entries = [{ directory: dir, file: 'a.cpp', ...command(path.join(dir, 'mode.h').replaceAll('\\', '/')) }, { directory: dir, file: 'b.cpp', command: 'clang++ -c b.cpp' }];
    sources(texts);
    const first = folderOf(databaseOf(entries), env());
    build(first, 'a.cpp', 'b.cpp');
    sources({ ...texts, 'mode.h': 'on' });
    folderOf(databaseOf(entries), env());
    expect(built(first)).toEqual([]);
  });
});
