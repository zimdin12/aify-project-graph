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
    /** Ask until clangd says that it is ready, then return the files that call target(). */
    callers: async () => {
      for (;;) {
        child.stdin.write(`${JSON.stringify({ id: '1', call: 'references', repoRoot, args: { file: 'target.h', line: 2, col: 5 } })}\n`);
        const { value, problem } = JSON.parse((await lines.next()).value);
        if (!value?.evidence) throw new Error(problem);
        if (value.evidence.ready) return value.references.map((r) => r.path).filter((p) => p !== 'target.cpp').sort();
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

describe('the folder of a setup', () => {
  it('is chosen by one process at a time: many that add one file with different flags never share a folder', async () => {
    const codeIntelDir = path.join(dir, 'code-intel');
    const entries = [{ directory: '/r', file: '/r/a.cpp', command: 'clang++ -c a.cpp' }];
    fs.mkdirSync(codeIntelDir);
    databaseDirOfSetup({ codeIntelDir, database: JSON.stringify(entries), command: 'clangd', env: {} });
    const url = (file) => pathToFileURL(path.join(import.meta.dirname, '..', '..', '..', 'mcp', 'stdio', 'code-intel', file)).href;
    const go = path.join(dir, 'go');
    const code = `import fs from 'node:fs'; import { databaseDirOfSetup } from ${JSON.stringify(url('clangd-index-setup.js'))};
      const [, , flag, codeIntelDir, entries, go] = process.argv;
      const database = JSON.stringify([...JSON.parse(entries), { directory: '/r', file: '/r/new.cpp', command: 'clang++ -DENABLE=' + flag }]);
      console.log('ready'); while (!fs.existsSync(go)); const folder = databaseDirOfSetup({ codeIntelDir, database, command: 'clangd', env: {} }); console.log(flag + ' ' + folder);`;
    const script = path.join(dir, 'starter.mjs');
    fs.writeFileSync(script, code);
    const starters = Array.from({ length: 6 }, (_, i) => {
      const child = spawn(process.execPath, [script, String(i % 2), codeIntelDir, JSON.stringify(entries), go], { windowsHide: true });
      let out = ''; child.stdout.on('data', (c) => { out += c; });
      return { ready: () => out.includes('ready'), done: new Promise((r) => { child.on('close', () => r(out.trim().split('\n').at(-1).trim())); }) };
    });
    while (!starters.every((s) => s.ready())) await new Promise((r) => { setTimeout(r, 20); });
    fs.writeFileSync(go, '');
    const chosen = (await Promise.all(starters.map((s) => s.done))).map((line) => [line[0], line.slice(2)]);
    const of = (flag) => new Set(chosen.filter(([f]) => f === flag).map(([, folder]) => folder));
    expect([of('0').size, of('1').size], 'the same flags, the same folder').toEqual([1, 1]);
    expect([...of('0')][0]).not.toBe([...of('1')][0]);
  }, 60_000);
});
