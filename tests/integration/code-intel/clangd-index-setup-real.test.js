// Two provider workers with different setups on one project, at the same time, with a real clangd. One cannot find a
// header that a caller asks for with __has_include, the other can. With one index for both, the second worker, and every
// later one, took over the first one's index and answered one caller of two, ready.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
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
