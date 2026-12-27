// Two provider workers with different setups on one project, at the same time, with a real clangd. One cannot find a
// header that a caller asks for with __has_include, the other can. With one index for both, the second worker, and every
// later one, took over the first one's index and answered one caller of two, ready.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { claimFolder } from '../../../mcp/stdio/code-intel/clangd-index-setup.js';
import { getLiveSession, shutdownAllSessions, usingSessions } from '../../../mcp/stdio/code-intel/live.js';
import { clangdAvailable } from './clangd-gate.js';

const APG = path.join(import.meta.dirname, '..', '..', '..', 'bin', 'apg.js');
const FILES = {
  '.gitignore': '.aify-graph/\n',
  'target.h': '#pragma once\nint target();\n',
  'target.cpp': '#include "target.h"\nint target() { return 1; }\n',
  'plain.cpp': '#include "target.h"\nint plain() { return target(); }\n',
  'guarded.cpp': '#include "target.h"\n#if __has_include(<toggle.h>)\nint guarded() { return target(); }\n#endif\n',
};
let dir;
let repoRoot;
const workers = [];

function worker(env = {}) {
  const child = spawn(process.execPath, [APG, 'provide'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, ...env } });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ended = new Promise((done) => { child.once('close', done); });
  const made = { stop: () => { child.stdin.end(); return ended; },
    callers: async () => [...new Set((await made.lines()).map((at) => at.split(':')[0]))],
    /** Ask until clangd says that it is ready, then return the lines that call target(). */
    lines: async () => {
      for (;;) {
        child.stdin.write(`${JSON.stringify({ id: '1', call: 'references', repoRoot, args: { file: 'target.h', line: 2, col: 5 } })}\n`);
        const { value, problem } = JSON.parse((await lines.next()).value);
        if (!value?.evidence) throw new Error(problem);
        if (value.evidence.ready) return value.references.filter((r) => r.path !== 'target.cpp').map((r) => `${r.path}:${r.range.start.line}`).sort();
      }
    } };
  workers.push(made);
  return made;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-index-setup-real-'));
  repoRoot = path.join(dir, 'repo');
  fs.mkdirSync(repoRoot);
  fs.mkdirSync(path.join(dir, 'headers'));
  fs.writeFileSync(path.join(dir, 'headers', 'toggle.h'), '');
  for (const [name, text] of Object.entries(FILES)) fs.writeFileSync(path.join(repoRoot, name), text);
  fs.writeFileSync(path.join(repoRoot, 'compile_commands.json'), JSON.stringify(['target.cpp', 'plain.cpp', 'guarded.cpp']
    .map((file) => ({ directory: repoRoot, file, command: `clang++ -std=c++17 -c ${file}` }))));
  const git = (...args) => execFileSync('git', ['-C', repoRoot, ...args], { windowsHide: true });
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
});
afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.stop()));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe.skipIf(!clangdAvailable)('two setups on one project (real clangd)', () => {
  it('keep their answers apart, also for the next worker', async () => {
    const without = worker();
    const withHeader = worker({ CPATH: path.join(dir, 'headers') });
    expect(await without.callers(), 'CONTROL: this setup does not see the second call').toEqual(['plain.cpp']);
    expect(await withHeader.callers()).toEqual(['guarded.cpp', 'plain.cpp']);
    await withHeader.stop();
    expect(await worker({ CPATH: path.join(dir, 'headers') }).callers(), 'from the stored index').toEqual(['guarded.cpp', 'plain.cpp']);
  }, 120_000);
});

/** Write the compile database with these files, `flags` for guarded.cpp. */
const listed = (files, flags = '') => fs.writeFileSync(path.join(repoRoot, 'compile_commands.json'), JSON.stringify(files
  .map((file) => ({ directory: repoRoot, file, command: `clang++ -std=c++17 ${file === 'guarded.cpp' ? flags : ''} -c ${file}` }))));

describe.skipIf(!clangdAvailable)('a running clangd (real)', () => {
  const ALL = ['target.cpp', 'plain.cpp', 'guarded.cpp'];

  it('★★★ never says ready with the answer of an earlier setup', async () => {
    listed(['target.cpp', 'plain.cpp']);
    const running = worker();
    expect(await running.callers()).toEqual(['plain.cpp']);
    fs.writeFileSync(path.join(repoRoot, 'later.cpp'), '#include "target.h"\n#ifndef HIDDEN\nint later() { return target(); }\n#endif\n');
    listed([...ALL, 'later.cpp']);
    expect(await running.callers(), 'a file added to the database').toEqual(['later.cpp', 'plain.cpp']);
    listed([...ALL, 'later.cpp'], `-I ${path.join(dir, 'headers').replaceAll('\\', '/')}`);
    expect(await running.callers(), 'other flags for a listed file').toEqual(['guarded.cpp', 'later.cpp', 'plain.cpp']);
    fs.writeFileSync(path.join(repoRoot, '.clangd'), 'CompileFlags:\n  Add: [-DHIDDEN]\n');
    expect(await running.callers(), 'a .clangd file').toEqual(['guarded.cpp', 'plain.cpp']);
  }, 120_000);

  it('★★★ answers with an edit that changed nothing but one file', async () => {
    listed(ALL);
    const running = worker();
    expect(await running.lines()).toEqual(['plain.cpp:2']);
    fs.appendFileSync(path.join(repoRoot, 'plain.cpp'), 'int more() { return target(); }\n');
    expect(await running.lines()).toEqual(['plain.cpp:2', 'plain.cpp:3']);
    fs.writeFileSync(path.join(repoRoot, 'plain.cpp'), `// moved\n${FILES['plain.cpp']}`);
    expect(await running.lines()).toEqual(['plain.cpp:3']);
  }, 60_000);

  // guard.cpp and body.inl keep their own text, so clangd takes their stored parts again: only the header or macro changed.
  const GUARD = '#if ENABLE\nint guard() { return target(); }\n#endif\n';
  const plainGuard = `#include "target.h"\n${GUARD}`;
  /** List all files and guard.cpp, with these flags for guard.cpp. */
  const withFlags = (flags) => fs.writeFileSync(path.join(repoRoot, 'compile_commands.json'), JSON.stringify([...ALL, 'guard.cpp']
    .map((file) => ({ directory: repoRoot, file, command: `clang++ -std=c++17 ${file === 'guard.cpp' ? flags : ''} -c ${file}` }))));
  it.each([
    ['a header', { 'mode.h': '#define ENABLE 0\n', 'guard.cpp': `#include "target.h"\n#include "mode.h"\n${GUARD}` }, 'mode.h', 'guard.cpp'],
    ['a file that a header includes', { 'mode.inl': '#define ENABLE 0\n', 'between.h': '#include "mode.inl"\n', 'guard.cpp': `#include "target.h"\n#include "between.h"\n${GUARD}` }, 'mode.inl', 'guard.cpp'],
    ['the source file that includes the call', { 'body.inl': GUARD, 'guard.cpp': '#include "target.h"\n#define ENABLE 0\n#include "body.inl"\n' }, 'guard.cpp', 'body.inl'],
  ])('★★★ answers with a call that an edit of %s switched on, and off again, also after new starts', async (_, files, edited, caller) => {
    const write = (name, text) => fs.writeFileSync(path.join(repoRoot, name), text);
    for (const [name, text] of Object.entries(files)) write(name, text);
    listed([...ALL, 'guard.cpp']);
    const running = worker();
    expect(await running.callers()).toEqual(['plain.cpp']);
    write(edited, files[edited].replace('ENABLE 0', 'ENABLE 1 // on'));
    expect(await running.callers(), 'the running one').toEqual([caller, 'plain.cpp'].sort());
    await running.stop();
    const next = worker();
    expect(await next.callers(), 'the next one').toEqual([caller, 'plain.cpp'].sort());
    await next.stop();
    write(edited, files[edited]);
    expect(await worker().callers(), 'edited while none ran').toEqual(['plain.cpp']);
  }, 120_000);

  it('★★★ loses a call that only a source had which left the compile database', async () => {
    const write = (name, text) => fs.writeFileSync(path.join(repoRoot, name), text);
    for (const [name, text] of Object.entries({ 'body.inl': GUARD, 'guard.cpp': '#include "target.h"\n#define ENABLE 1\n#include "body.inl"\n', 'other.cpp': '#include "target.h"\n#include "body.inl"\n' })) write(name, text);
    listed([...ALL, 'guard.cpp']);
    const running = worker();
    expect(await running.callers()).toEqual(['body.inl', 'plain.cpp']);
    listed([...ALL, 'guard.cpp', 'other.cpp']);
    expect(await running.callers(), 'CONTROL: another source keeps the file in use').toEqual(['body.inl', 'plain.cpp']);
    listed([...ALL, 'other.cpp']);
    expect(await running.callers()).toEqual(['plain.cpp']);
  }, 120_000);

  it.each([
    ['a first line behind a byte order mark', { 'guard.cpp': `\uFEFF#include "mode.h"\n${plainGuard}` }],
    ['-includemode.h', { 'guard.cpp': plainGuard }, '-includemode.h'],
    ['-include in a .clangd file', { 'guard.cpp': plainGuard, '.clangd': 'CompileFlags: { Add: [-include, mode.h] }\n' }],
    ['a file with an ending that says nothing', { 'guard.cpp': `#include "list.def"\n${plainGuard}`, 'list.def': '#include "mode.h"\n' }],
    ['a header outside the project', { 'guard.cpp': `#include <list.h>\n${plainGuard}`, '../headers/list.h': '#include "mode.h"\n' }, '-I. -I../headers'],
    ['a name that a macro puts together', { 'guard.cpp': `#define TEXT(x) #x\n#define NAMED(x) TEXT(x.h)\n#include NAMED(mode)\n${plainGuard}` }],
  ])('★★★ answers with a call that a header switched on which got in through %s', async (_, files, flags = '') => {
    for (const [name, text] of Object.entries({ ...files, 'mode.h': '#define ENABLE 0\n' })) fs.writeFileSync(path.join(repoRoot, name), text);
    withFlags(flags);
    const running = worker();
    expect(await running.callers()).toEqual(['plain.cpp']);
    fs.writeFileSync(path.join(repoRoot, 'mode.h'), '#define ENABLE 1 // on\n');
    expect(await running.callers()).toEqual(['guard.cpp', 'plain.cpp']);
    await running.stop();
    expect(await worker().callers(), 'after a new start').toEqual(['guard.cpp', 'plain.cpp']);
  }, 120_000);

  // clangd keeps one meaning of body.inl. Here it is that of guard.cpp, and other.cpp, which never has the call, keeps it in use.
  it.each([
    ['the source file', { 'guard.cpp': '#include "target.h"\n#define ENABLE 1\n#include "body.inl"\n' }, 'guard.cpp', 'ENABLE 1', 'ENABLE 0'],
    ['a header before it', { 'mode.h': '#define ENABLE 1\n', 'guard.cpp': '#include "target.h"\n#include "mode.h"\n#include "body.inl"\n' }, 'mode.h', 'ENABLE 1', 'ENABLE 0'],
    ['a header before it, whose file a macro names earlier', { 'mode.h': '#define ENABLE 1\n', 'guard.cpp': '#include "target.h"\n#define BODY "body.inl"\n#include "mode.h"\n#include BODY\n' }, 'mode.h', 'ENABLE 1', 'ENABLE 0'],
    ['a header before it, which another branch includes later', { 'mode.h': '#define ENABLE 1\n', 'guard.cpp': '#include "target.h"\n#ifdef ALT\n#include "body.inl"\n#else\n#include "mode.h"\n#include "body.inl"\n#endif\n' }, 'mode.h', 'ENABLE 1', 'ENABLE 0'],
    ['the include itself', { 'guard.cpp': '#include "target.h"\n#define ENABLE 1\n#include "body.inl"\n' }, 'guard.cpp', '#include "body.inl"', ''],
    ['an include between them', { 'between.h': '#include "body.inl"\n', 'guard.cpp': '#include "target.h"\n#define ENABLE 1\n#include "between.h"\n' }, 'between.h', '#include "body.inl"', ''],
  ])('★★★ loses a call in a file that two sources include, when an edit of %s takes it away', async (_, files, edited, from, to) => {
    const write = (name, text) => fs.writeFileSync(path.join(repoRoot, name), text);
    for (const [name, text] of Object.entries({ ...files, 'body.inl': GUARD, 'other.cpp': '#include "target.h"\n#include "body.inl"\n' })) write(name, text);
    listed([...ALL, 'guard.cpp']);
    const running = worker();
    expect(await running.callers()).toEqual(['body.inl', 'plain.cpp']);
    listed([...ALL, 'guard.cpp', 'other.cpp']);
    expect(await running.callers(), 'CONTROL: the second source does not take it away').toEqual(['body.inl', 'plain.cpp']);
    write(edited, files[edited].replace(from, to));
    expect(await running.callers()).toEqual(['plain.cpp']);
    await running.stop();
    expect(await worker().callers(), 'after a new start').toEqual(['plain.cpp']);
  }, 120_000);

  it.each([
    ['a header that a build generated', 'build/mode.h', { 'guard.cpp': `#include "target.h"\n#include "build/mode.h"\n${GUARD}` }],
    ['a generated header behind another file', 'build/mode.h', { 'guard.cpp': `#include "target.h"\n#include "list.def"\n${GUARD}`, 'list.def': '#include "build/mode.h"\n' }],
    ['a file with an ending of its own', 'mode.def', { 'guard.cpp': `#include "target.h"\n#include "mode.def"\n${GUARD}` }],
    ['one that such a file includes', 'mode.tpp', { 'guard.cpp': `#include "target.h"\n#include "list.def"\n${GUARD}`, 'list.def': '#include "mode.tpp"\n' }],
    ['one whose name a macro puts together', 'mode.def', { 'guard.cpp': `#define TEXT(x) #x\n#define NAMED(x) TEXT(x.def)\n#include NAMED(mode)\n${plainGuard}` }],
    ['one that only an option names', 'mode.def', { 'guard.cpp': plainGuard }, '-include mode.def'],
    ['a header outside the project', '../headers/mode.h', { 'guard.cpp': `#include <mode.h>\n${plainGuard}` }, '-I../headers'],
  ])('★★★ answers with a call that %s switched on, in the running one and after a new start', async (_, mode, files, flags = '') => {
    fs.mkdirSync(path.join(repoRoot, 'build'));
    for (const [name, text] of Object.entries({ ...files, [mode]: '#define ENABLE 0\n' })) fs.writeFileSync(path.join(repoRoot, name), text);
    withFlags(flags);
    const running = worker();
    expect(await running.callers()).toEqual(['plain.cpp']);
    fs.writeFileSync(path.join(repoRoot, mode), '#define ENABLE 1 // on\n');
    expect(await running.callers()).toEqual(['guard.cpp', 'plain.cpp']);
    await running.stop();
    fs.writeFileSync(path.join(repoRoot, mode), '#define ENABLE 0\n');
    expect(await worker().callers(), 'edited while none ran').toEqual(['plain.cpp']);
  }, 120_000);

  it('★★★ answers with a call that a header switched on which a build made only now', async () => {
    fs.mkdirSync(path.join(repoRoot, 'build'));
    fs.writeFileSync(path.join(repoRoot, 'guard.cpp'), `#include "target.h"\n#if __has_include(<mode.h>)\n#include <mode.h>\n#endif\n${GUARD}`);
    withFlags('-Ibuild');
    const running = worker();
    expect(await running.callers()).toEqual(['plain.cpp']);
    fs.writeFileSync(path.join(repoRoot, 'build', 'mode.h'), '#define ENABLE 1\n');
    expect(await running.callers()).toEqual(['guard.cpp', 'plain.cpp']);
  }, 60_000);

  // defaults/mode.h is found until a build makes one that comes first.
  it.each([
    ['-I', '-Ibuild -Idefaults'],
    ['-I outside the project', '-I../headers -Idefaults', '../headers'],
    ['a .clangd file', '-idirafter defaults', 'build', { '.clangd': 'CompileFlags: { Add: [-Ibuild] }\n' }],
    ['-I for a header that an option includes', '-include mode.h -Ibuild -Idefaults', 'build', { 'guard.cpp': plainGuard }],
    ['-I for one that a .clangd file includes', '-Ibuild -Idefaults', 'build', { '.clangd': 'CompileFlags: { Add: [-include, mode.h] }\n', 'guard.cpp': plainGuard }],
    ['a .clangd file with a space in the folder', '-idirafter defaults', 'build/made code', { '.clangd': 'CompileFlags: { Add: ["-Ibuild/made code"] }\n' }],
    ['the environment', '-idirafter defaults', 'build', {}, () => ({ CPATH: path.join(repoRoot, 'build') })],
  ])('★★★ answers with a call that a new header switched on which comes before the one in use, by %s', async (_, flags, folder = 'build', files = {}, env = () => ({})) => {
    for (const each of ['build/made code', 'defaults']) fs.mkdirSync(path.join(repoRoot, each), { recursive: true });
    for (const [name, text] of Object.entries({ 'defaults/mode.h': '#define ENABLE 0\n', 'guard.cpp': `#include <mode.h>\n${plainGuard}`, ...files })) fs.writeFileSync(path.join(repoRoot, name), text);
    withFlags(flags);
    const running = worker(env());
    expect(await running.callers()).toEqual(['plain.cpp']);
    fs.writeFileSync(path.join(repoRoot, folder, 'mode.h'), '#define ENABLE 1\n');
    expect(await running.callers()).toEqual(['guard.cpp', 'plain.cpp']);
    await running.stop();
    fs.rmSync(path.join(repoRoot, folder, 'mode.h'));
    expect(await worker(env()).callers(), 'gone while none ran').toEqual(['plain.cpp']);
  }, 60_000);

  it('leaves the rest of the index alone after an edit of a source, and builds all of it again after one of a header', async () => {
    listed(ALL);
    const running = worker();
    await running.callers();
    const built = () => { const [folder] = fs.readdirSync(path.join(repoRoot, '.aify-graph', 'code-intel'), { withFileTypes: true }).filter((entry) => entry.isDirectory());
      const parts = path.join(repoRoot, '.aify-graph', 'code-intel', folder.name, '.cache', 'clangd', 'index');
      return new Map(fs.readdirSync(parts).filter((name) => name.endsWith('.idx')).map((name) => [name.split('.').slice(0, 2).join('.'), fs.statSync(path.join(parts, name)).mtimeMs])); };
    const changedSince = (before) => [...built()].filter(([name, time]) => before.get(name) !== time).map(([name]) => name).sort();
    let before = built();
    fs.appendFileSync(path.join(repoRoot, 'plain.cpp'), '// more\n');
    await running.callers();
    expect(changedSince(before)).toEqual(['plain.cpp']);
    before = built();
    fs.appendFileSync(path.join(repoRoot, 'target.h'), '// more\n');
    await running.callers();
    expect(changedSince(before)).toEqual(['guarded.cpp', 'plain.cpp', 'target.cpp', 'target.h']);
  }, 60_000);

  it.each(['mode.h', 'mode.def'])('★★★ answers with a call that a new %s switched on', async (mode) => {
    fs.writeFileSync(path.join(repoRoot, 'guard.cpp'), `#include "target.h"\n#if __has_include("${mode}")\n#include "${mode}"\n#endif\n${GUARD}`);
    listed([...ALL, 'guard.cpp']);
    const running = worker();
    expect(await running.callers()).toEqual(['plain.cpp']);
    fs.writeFileSync(path.join(repoRoot, mode), '#define ENABLE 1\n');
    expect(await running.callers()).toEqual(['guard.cpp', 'plain.cpp']);
    fs.rmSync(path.join(repoRoot, mode));
    expect(await running.callers(), 'and gone again').toEqual(['plain.cpp']);
  }, 60_000);

  it('★★★ keeps its answer from one that runs beside it since before the edit', async () => {
    fs.writeFileSync(path.join(repoRoot, 'mode.h'), '#define ENABLE 0\n');
    fs.writeFileSync(path.join(repoRoot, 'guard.cpp'), `#include "target.h"\n#include "mode.h"\n${GUARD}`);
    listed([...ALL, 'guard.cpp']);
    const old = worker();
    expect(await old.callers()).toEqual(['plain.cpp']);
    fs.writeFileSync(path.join(repoRoot, 'mode.h'), '#define ENABLE 1 // on\n');
    const later = worker();
    expect(await later.callers()).toEqual(['guard.cpp', 'plain.cpp']);
    expect(await old.callers()).toEqual(['guard.cpp', 'plain.cpp']);
    expect(await later.callers()).toEqual(['guard.cpp', 'plain.cpp']);
  }, 120_000);

  it('★★★ goes on while its setup stays, and ends with the last call that uses it when another one takes its place', async () => {
    try {
      let answered;
      let first;
      const call = usingSessions(async () => { first = await getLiveSession({ language: 'cpp', projectRoot: repoRoot }); await new Promise((done) => { answered = done; }); })();
      await expect.poll(() => answered, { timeout: 20_000 }).toBeTruthy();
      const second = await usingSessions(async () => {
        expect(await getLiveSession({ language: 'cpp', projectRoot: repoRoot })).toBe(first);
        listed(['target.cpp', 'plain.cpp']);
        return getLiveSession({ language: 'cpp', projectRoot: repoRoot });
      })();
      expect(second).not.toBe(first);
      expect(first.client.dead, 'the first call is still using it').toBeFalsy();
      answered();
      await call;
      await expect.poll(() => first.client.dead, { timeout: 10_000 }).toBe(true);
      expect(second.client.dead).toBeFalsy();
    } finally { await shutdownAllSessions(); }
  }, 60_000);

  it('★★★ ends with the server that started it, also one out of use', async () => {
    try {
      const first = await getLiveSession({ language: 'cpp', projectRoot: repoRoot });
      first.calls += 1;
      listed(['target.cpp', 'plain.cpp']);
      const second = await getLiveSession({ language: 'cpp', projectRoot: repoRoot });
      expect(first.client.dead).toBeFalsy();
      await shutdownAllSessions();
      await expect.poll(() => [first.client.dead, second.client.dead], { timeout: 10_000, message: 'long before the idle window' }).toEqual([true, true]);
    } finally { await shutdownAllSessions(); }
  }, 60_000);

  it('★★★ that is still starting is not handed to a call with a newer setup', async () => {
    try {
      let first;
      let second;
      const starting = usingSessions(async () => { first = await getLiveSession({ language: 'cpp', projectRoot: repoRoot }); await expect.poll(() => second, { timeout: 30_000 }).toBeTruthy(); return first.client.dead; })();
      listed(['target.cpp', 'plain.cpp']);
      second = await getLiveSession({ language: 'cpp', projectRoot: repoRoot });
      expect(await starting, 'the first call goes on with its own').toBeFalsy();
      expect(second).not.toBe(first);
    } finally { await shutdownAllSessions(); }
  }, 60_000);

  it('★★★ sees a change of a database that APG_COMPILE_DB names, outside the project', async () => {
    const elsewhere = path.join(dir, 'build');
    fs.mkdirSync(elsewhere);
    const flags = (text) => fs.writeFileSync(path.join(elsewhere, 'compile_commands.json'), JSON.stringify(ALL
      .map((file) => ({ directory: repoRoot, file: path.join(repoRoot, file), command: `clang++ -std=c++17 ${text} -c ${file}` }))));
    flags('-DUNUSED');
    const running = worker({ APG_COMPILE_DB: elsewhere });
    expect(await running.callers()).toEqual(['plain.cpp']);
    flags(`-I ${path.join(dir, 'headers').replaceAll('\\', '/')}`);
    expect(await running.callers()).toEqual(['guarded.cpp', 'plain.cpp']);
  }, 60_000);
});

describe('the folder of a setup, chosen by two processes', () => {
  const MODULE = pathToFileURL(path.join(import.meta.dirname, '..', '..', '..', 'mcp', 'stdio', 'code-intel', 'clangd-index-setup.js')).href;
  const entry = (file, flags = '') => ({ directory: '/r', file: `/r/${file}`, command: `clang++ ${flags} -c ${file}` });
  let codeIntelDir;
  beforeEach(() => {
    codeIntelDir = path.join(dir, 'code-intel');
    fs.mkdirSync(codeIntelDir);
    claimFolder({ projectRoot: codeIntelDir, codeIntelDir, database: JSON.stringify([entry('a.cpp')]), command: 'clangd', env: {} }).release();
  });

  /** A process that adds new.cpp with `flag`. With `gate` it stops after it read the known commands, until that file exists. */
  function chooser(flag, gate = '') {
    const code = `import fs from 'node:fs';
      const [codeIntelDir, database, gate] = process.argv.slice(2); const read = fs.readFileSync;
      const sleep = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      if (gate) fs.readFileSync = (file, ...rest) => { const text = read(file, ...rest);
        if (String(file).endsWith('commands.json') && !String(file).endsWith('compile_commands.json')) { fs.writeSync(1, 'reading\\n'); while (!fs.existsSync(gate)) sleep(); }
        return text; };
      const { claimFolder } = await import(${JSON.stringify(MODULE)});
      fs.writeSync(1, 'chosen ' + claimFolder({ projectRoot: codeIntelDir, codeIntelDir, database, command: 'clangd', env: {} }).dir);`;
    const script = path.join(dir, 'chooser.mjs');
    fs.writeFileSync(script, code);
    const child = spawn(process.execPath, [script, codeIntelDir, JSON.stringify([entry('a.cpp'), entry('new.cpp', flag)]), gate], { windowsHide: true });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    const closed = new Promise((done) => { child.once('close', done); });
    return { stop: () => { child.kill('SIGKILL'); return closed; }, chosen: () => out.split('chosen ')[1],
      says: async (word) => { while (!out.includes(word)) { if (child.exitCode !== null && !out.includes(word)) throw new Error(`ended without "${word}": ${out}`); await new Promise((r) => { setTimeout(r, 20); }); } },
      folder: async () => { await closed; return out.split('chosen ')[1]; } };
  }

  it('is not chosen while another process is choosing, however long that one stalls', async () => {
    const gate = path.join(dir, 'go');
    const stalled = chooser('-DENABLE=1', gate);
    await stalled.says('reading');
    const second = chooser('-DENABLE=0');
    await new Promise((r) => { setTimeout(r, 12_000); });
    expect(second.chosen(), 'the first can still write').toBeUndefined();
    fs.writeFileSync(gate, '');
    const folders = [await stalled.folder(), await second.folder()];
    expect(folders[0]).toBeTruthy();
    expect(folders[1]).toBeTruthy();
    expect(folders[1], 'other flags for one file').not.toBe(folders[0]);
  }, 60_000);

  it('does not wait for a process that died while choosing', async () => {
    const dies = chooser('-DENABLE=1', path.join(dir, 'never'));
    await dies.says('reading');
    await dies.stop();
    expect(await chooser('-DENABLE=0').folder()).toBeTruthy();
  }, 15_000);
});
