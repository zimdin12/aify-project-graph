// Each setup of clangd has its own index. Shared, a session with other include paths or flags fills it with answers that
// look complete: on a real project 1 use of 10, ready, for months. The real clangd is in
// tests/integration/code-intel/clangd-index-setup-real.test.js.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { prepareCompileDb } from '../../../mcp/stdio/code-intel/compile-db.js';
import { buildClangdSpawn } from '../../../mcp/stdio/code-intel/resolve-clangd.js';
import { recordOf } from '../../../mcp/stdio/code-intel/index-parts.js';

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

  it('takes a file back with other flags after it was gone: the index with the old ones was emptied', () => {
    const first = start();
    start([entry('a.cpp')]);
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

describe('a folder and the index in it', () => {
  const place = (folder) => path.join(folder, '.cache', 'clangd', 'index');
  const at = (name) => path.join(dir, name);
  const address = (name) => pathToFileURL(at(name)).href;
  /** Write a part for each file with what it includes, as clangd does when it has read them. */
  const build = (folder, parts, packed = false) => {
    fs.mkdirSync(place(folder), { recursive: true });
    for (const [name, includes] of Object.entries(parts)) fs.writeFileSync(path.join(place(folder), `${path.basename(name)}.0123456789ABCDEF.idx`), partOf([name, ...includes].map(address), packed));
  };
  /** A RIFF file of the strings and one record: flags, the number of the file's string, 8 bytes, and the numbers of its includes. */
  const partOf = (addresses, packed) => {
    const text = Buffer.from(addresses.map((each) => `${each}\0`).join(''));
    const size = Buffer.alloc(4);
    size.writeUInt32LE(packed ? text.length : 0);
    const chunk = (id, body) => { const head = Buffer.alloc(8); head.write(id, 'latin1'); head.writeUInt32LE(body.length, 4); return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]); };
    const chunks = Buffer.concat([Buffer.from('CdIx'), chunk('stri', Buffer.concat([size, packed ? zlib.deflateSync(text) : text])), chunk('srcs', Buffer.from([1, 0, ...Array(8).fill(0), addresses.length - 1, ...addresses.slice(1).map((_, n) => n + 1)]))]);
    return chunk('RIFF', chunks);
  };
  const built = (folder) => fs.readdirSync(place(folder)).map((name) => name.split('.0123')[0]).sort();
  const source = (file, flags = '') => ({ directory: dir, file, command: `clang++ ${flags} -c ${file}` });
  const PARTS = { 'a.cpp': ['mode.h'], 'b.cpp': [], 'mode.h': [] };
  const ALL = ['a.cpp', 'b.cpp', 'mode.h'];
  let compileDb;
  /** A folder with an index of a.cpp, which includes mode.h, and b.cpp. The first start has no parts, and the second knows all files. */
  const withIndex = ({ parts = PARTS, flags = '', texts = {} } = {}) => {
    for (const [name, text] of Object.entries({ 'mode.h': '// off', 'a.cpp': '#include "mode.h"\nint a;\n', 'b.cpp': 'int b;\n', ...texts })) inRepo(name, text);
    compileDb = databaseOf([source('a.cpp', flags), source('b.cpp')]);
    const folder = folderOf(compileDb);
    build(folder, parts);
    expect(folderOf(compileDb), 'CONTROL: nothing changed').toBe(folder);
    expect(built(folder)).toEqual(Object.keys(parts).map((name) => path.basename(name)).sort());
    return folder;
  };
  const after = (change, folder, database = compileDb) => { change(); expect(folderOf(database)).toBe(folder); return built(folder); };

  it('★★★ is nobody else\'s: a second start gets a copy of the index, and the folder is free when the first has ended', () => {
    const first = withIndex();
    const held = hold({ compileDb });
    const second = hold({ compileDb });
    expect(held.dir).toBe(first);
    expect(second.dir).not.toBe(first);
    expect(built(second.dir)).toEqual(ALL);
    held.release();
    expect(hold({ compileDb }).dir).toBe(first);
  });

  it('★★★ stays in use while the clangd of a killed process still runs', () => {
    const first = hold();
    first.release();
    first.servedBy(process.pid);
    expect(hold().dir).not.toBe(first.dir);
  });

  it('★★★ gets a copy without the index when that does not hold, and leaves the other alone', () => {
    const first = withIndex();
    hold({ compileDb });
    inRepo('mode.h', '// on now');
    expect(built(hold({ compileDb }).dir)).toEqual([]);
    expect(built(first)).toEqual(ALL);
  });

  it.each([
    ['a header it was built from changed', () => inRepo('mode.h', '// on now')],
    ['a header it was built from is gone', () => fs.rmSync(at('mode.h'))],
    ['a source has another include', () => inRepo('a.cpp', '#include <vector>\n#include "mode.h"\nint a;\n')],
    ['there is a new header', () => inRepo('new.h', '')],
    ['clangd\'s record cannot be read', () => fs.writeFileSync(path.join(place(folderOf(compileDb)), 'c.cpp.0123456789ABCDEF.idx'), 'another format')],
    ['it is not known when it was built', () => fs.rmSync(path.join(folderOf(compileDb), 'inputs.json'))],
  ])('★★★ loses the index when %s', (_, change) => {
    const folder = withIndex();
    expect(after(change, folder)).toEqual([]);
  });

  it('★★★ loses the index when a source has no command any more: a shared header can have its meaning', () => {
    const folder = withIndex();
    expect(after(() => {}, folder, databaseOf([source('b.cpp')]))).toEqual([]);
  });

  it.each([
    ['a source changed after its last include', () => inRepo('a.cpp', '#include "mode.h"\nint a, more;\n')],
    ['a file changed that no compiler read', () => inRepo('notes.txt', 'more')],
    ['a source has a command now', () => {}, () => databaseOf([source('a.cpp'), source('b.cpp'), source('c.cpp')])],
  ])('keeps the index when %s: clangd builds what is needed', (_, change, database = () => compileDb) => {
    const folder = withIndex({ texts: { 'notes.txt': '', 'c.cpp': 'int c;\n' } });
    expect(after(change, folder, database())).toEqual(ALL);
  });

  it('★★★ loses the index when a source changed that another file includes', () => {
    const folder = withIndex({ parts: { ...PARTS, 'b.cpp': ['a.cpp'] } });
    expect(after(() => inRepo('a.cpp', '#include "mode.h"\nint a, more;\n'), folder)).toEqual([]);
  });

  it.each([
    ['only the record has', { 'a.cpp': ['mode.h', 'list.def'], 'b.cpp': [], 'mode.h': [], 'list.def': [] }, 'list.def'],
    ['is in an ignored folder', { 'a.cpp': ['mode.h', 'build/made.h'], 'b.cpp': [], 'mode.h': [], 'build/made.h': [] }, 'build/made.h'],
  ])('★★★ loses the index when a file changed that %s', (_, parts, name) => {
    fs.mkdirSync(at('build'), { recursive: true });
    inRepo(name, '// one');
    const folder = withIndex({ parts });
    expect(after(() => inRepo(name, '// another'), folder)).toEqual([]);
  });

  it.each([
    ['-I', () => '-Ibuild/gen'],
    ['-isystem and a word after it', () => '-isystem build/gen'],
    ['a response file', () => { inRepo('f.rsp', '-I build/gen'); return '@f.rsp'; }],
  ])('★★★ loses the index when a build made a header that an include would find by %s', (_, flags) => {
    fs.mkdirSync(at('build/gen'), { recursive: true });
    const folder = withIndex({ flags: flags(), texts: { 'a.cpp': '#include "mode.h"\n#if __has_include("made.h")\n#include "made.h"\n#endif\nint a;\n' } });
    expect(after(() => inRepo('build/gen/other.h', ''), folder), 'CONTROL: one that nothing names').toEqual(ALL);
    expect(after(() => inRepo('build/gen/made.h', ''), folder)).toEqual([]);
  });

  const inConfig = (text) => () => { inRepo('.clangd', text); return ''; };
  const inResponse = (text) => () => { inRepo('f.rsp', text); return '@f.rsp'; };
  it.each([
    ['a double quoted value in .clangd', inConfig('CompileFlags: { Add: ["-Ibuild/made code"] }\n')],
    ['a single quoted one', inConfig("CompileFlags: { Add: ['-Ibuild/made code'] }\n")],
    ['one with an escape', inConfig('CompileFlags: { Add: ["-Ibuild\\x2fmade\\x20code"] }\n')],
    ['one without quotes', inConfig('CompileFlags: { Add: [-DX, -Ibuild/made code] }\n')],
    ['two values', inConfig('CompileFlags: { Add: [-I, "build/made code"] }\n')],
    ['a list with a value on each line', inConfig('CompileFlags:\n  Add:\n    - -DX # a comment\n    - -Ibuild/made code # another\n')],
    ['a list with a quoted value on each line', inConfig('CompileFlags:\n  Add:\n    - "-DX=\\"a, b\\""\n    - "-Ibuild/made code"\n')],
    ['a value that is no list', inConfig('CompileFlags:\n  Add: "-Ibuild/made code"\n')],
    ['an option in quotes', () => '\\"-Ibuild/made code\\"'],
    ['an option with a quoted end', () => '-I\\"build/made code\\"'],
    ['an option in single quotes', () => "'-Ibuild/made code'"],
    ['an option with an escaped space', () => '-Ibuild/made\\\\ code'],
    ['a response file with quotes', inResponse('-I"build/made code"')],
    ['a response file with an escaped space', inResponse('-Ibuild/made\\ code')],
  ])('★★★ looks for new headers in a folder with a space in its name, by %s', (_, flags) => {
    fs.mkdirSync(at('build/made code'), { recursive: true });
    const folder = withIndex({ flags: JSON.parse(`"${flags()}"`), texts: { 'a.cpp': '#include "mode.h"\n#include <made.h>\n' } });
    expect(after(() => inRepo('build/made code/made.h', ''), folder)).toEqual([]);
  });

  describe('while its clangd runs', () => {
    it('★★★ says that the index does not hold any more, also for a file clangd read only now', () => {
      inRepo('list.def', '// one');
      for (const [name, text] of [['mode.h', ''], ['a.cpp', '#include "mode.h"\n'], ['b.cpp', '']]) inRepo(name, text);
      const { dir: folder, inputs } = hold({ compileDb: databaseOf([source('a.cpp'), source('b.cpp')]) });
      expect(inputs.holds()).toBe(true);
      expect(inputs.unseen()).toBe(false);
      build(folder, { 'a.cpp': ['mode.h', 'list.def'], 'list.def': [] });
      expect(inputs.unseen(), 'clangd has read files since').toBe(true);
      expect(inputs.holds(), 'they are older than the start').toBe(true);
      expect(inputs.unseen()).toBe(false);
      inRepo('list.def', '// another');
      expect(inputs.holds()).toBe(false);
    });

    it('still holds when a header that clangd read asks for a file of a known name in another place', () => {
      for (const folder of ['build/one', 'build/two']) { fs.mkdirSync(at(folder), { recursive: true }); inRepo(`${folder}/common.h`, ''); }
      for (const [name, text] of [['a.cpp', '#include "one/common.h"\n#include "mode.h"\n'], ['mode.h', '#include "two/common.h"\n']]) inRepo(name, text);
      const { dir: folder, inputs } = hold({ compileDb: databaseOf([source('a.cpp', '-Ibuild')]) });
      build(folder, { 'a.cpp': ['build/one/common.h', 'mode.h'], 'mode.h': [] });
      expect(inputs.holds()).toBe(true);
      expect(folderOf(databaseOf([source('a.cpp', '-Ibuild')])), 'CONTROL: another folder, this one is in use').not.toBe(folder);
      inRepo('build/two/common.h', 'changed');
      expect(inputs.holds(), 'a file that nothing was known of, newer than the start').toBe(false);
    });

    it('goes on with what it knows when the record cannot be read, instead of starting again for every question', () => {
      for (const name of ['a.cpp', 'b.cpp']) inRepo(name, '');
      const { dir: folder, inputs } = hold({ compileDb: databaseOf([source('a.cpp'), source('b.cpp')]) });
      fs.mkdirSync(place(folder), { recursive: true });
      fs.writeFileSync(path.join(place(folder), 'a.cpp.0123456789ABCDEF.idx'), 'another format');
      expect(inputs.holds()).toBe(true);
      inRepo('a.cpp', 'int more;');
      expect(inputs.holds()).toBe(false);
    });
  });

  it('★★★ loses the index when a file changed that clangd read since the start, also when the folder was copied after that', () => {
    inRepo('list.def', '// one');
    const folder = withIndex();
    build(folder, { 'a.cpp': ['mode.h', 'list.def'], 'list.def': [] });
    inRepo('list.def', '// another');
    // A copy has the time of the copying on some systems.
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(folder, 'inputs.json'), later, later);
    expect(after(() => {}, folder)).toEqual([]);
  });

  it('has a record of each file, packed or not', () => {
    const folder = start();
    build(folder, { 'one.cpp': ['one.h'] });
    build(folder, { 'the two.cpp': ['one.h', 'two.h'] }, true);
    const record = recordOf(folder);
    expect(record.read()).toBe(true);
    const names = (files) => [...files].map((file) => path.basename(file)).sort();
    expect(names(record.files.keys())).toEqual(['one.cpp', 'one.h', 'the two.cpp', 'two.h']);
    expect(names(record.included)).toEqual(['one.h', 'two.h']);
  });
});
