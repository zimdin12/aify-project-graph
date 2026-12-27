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
import { databaseDirOfSetup } from '../../../mcp/stdio/code-intel/clangd-index-setup.js';
import { getLiveSession, shutdownAllSessions } from '../../../mcp/stdio/code-intel/live.js';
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

  it('★★★ goes on while its setup stays, and is not cut off when another one takes its place', async () => {
    try {
      const first = await getLiveSession({ language: 'cpp', projectRoot: repoRoot });
      expect(await getLiveSession({ language: 'cpp', projectRoot: repoRoot })).toBe(first);
      listed(['target.cpp', 'plain.cpp']);
      const second = await getLiveSession({ language: 'cpp', projectRoot: repoRoot });
      expect(second).not.toBe(first);
      expect(first.client.dead, 'another call may still be using it').toBeFalsy();
      expect(await getLiveSession({ language: 'cpp', projectRoot: repoRoot })).toBe(second);
      await shutdownAllSessions();
      await expect.poll(() => [first.client.dead, second.client.dead], { timeout: 10_000, message: 'both end with the server that started them, long before the idle window' }).toEqual([true, true]);
    } finally { await shutdownAllSessions(); }
  }, 60_000);

  it('★★★ that is still starting is not handed to a call with a newer setup', async () => {
    try {
      const starting = getLiveSession({ language: 'cpp', projectRoot: repoRoot });
      listed(['target.cpp', 'plain.cpp']);
      const second = await getLiveSession({ language: 'cpp', projectRoot: repoRoot });
      const first = await starting;
      expect(second).not.toBe(first);
      expect(first.client.dead, 'the first call goes on with its own').toBeFalsy();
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
    databaseDirOfSetup({ codeIntelDir, database: JSON.stringify([entry('a.cpp')]), command: 'clangd', env: {} });
  });

  /** A process that adds new.cpp with `flag`. With `gate` it stops after it read the known commands, until that file exists. */
  function chooser(flag, gate = '') {
    const code = `import fs from 'node:fs';
      const [codeIntelDir, database, gate] = process.argv.slice(2); const read = fs.readFileSync;
      const sleep = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      if (gate) fs.readFileSync = (file, ...rest) => { const text = read(file, ...rest);
        if (String(file).endsWith('commands.json') && !String(file).endsWith('compile_commands.json')) { fs.writeSync(1, 'reading\\n'); while (!fs.existsSync(gate)) sleep(); }
        return text; };
      const { databaseDirOfSetup } = await import(${JSON.stringify(MODULE)});
      fs.writeSync(1, 'chosen ' + databaseDirOfSetup({ codeIntelDir, database, command: 'clangd', env: {} }));`;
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
