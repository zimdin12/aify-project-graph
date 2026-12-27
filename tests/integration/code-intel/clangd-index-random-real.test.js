// Random include graphs and random edits: the answer of a running worker against that of a new index for each source. It
// found an edit in a file with an ending of its own, and a build folder named by a relative path, that no other test had.
// The seed is fixed. For a long run: APG_RANDOM_SEED=66 APG_RANDOM_PROJECTS=9 APG_RANDOM_EDITS=25.
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { clangdAvailable } from './clangd-gate.js';

const APG = path.join(import.meta.dirname, '..', '..', '..', 'bin', 'apg.js');
const number = (name, otherwise) => Number(process.env[name] ?? otherwise);
const PROJECTS = number('APG_RANDOM_PROJECTS', 1);
const EDITS = number('APG_RANDOM_EDITS', 15);

let seed = number('APG_RANDOM_SEED', 12);
const below = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
const pick = (list) => list[below(list.length)];

/** Each defines a macro of its own number as 0 or 1, and has a call that depends on another one. */
const HEADERS = ['h0.h', 'h1.h', 'h2.hpp', 'h3.inl', 'h4.def', 'build/h5.h', 'h6.inc', 'h7.h'];
const WAYS = [
  (h) => `#include "${h}"`,
  (h) => `#include <${h}>`,
  (h) => `# /* x */ include /* y */ "${h}"`,
  (h) => `#include \\\n  "${h}"`,
  (h) => `/* a\n */ #include "${h}"`,
  (h) => `#define NAME_${h.replace('.', '_')} "${h}"\n#include NAME_${h.replace('.', '_')}`,
  (h) => `#if __has_include("${h}")\n#include "${h}"\n#endif`,
];
const isSource = (name) => name.endsWith('.cpp');
const macroOf = (header) => /\d/u.exec(header)[0];
/** One in three also stands further up, where no compiler takes it. */
const include = (header) => ({ header, way: pick(WAYS), early: below(3) === 0 });

function randomProject() {
  const some = (headers) => headers.filter(() => below(3) === 0).map(include);
  const files = new Map(HEADERS.map((name, at) => [name, { mark: below(4) === 0, on: below(2), asks: [below(8), below(8)], includes: some(HEADERS.slice(0, at)) }]));
  for (let n = 0; n < 6; n += 1) files.set(`s${n}.cpp`, { mark: below(4) === 0, includes: some(HEADERS), asks: [below(8), below(8), below(8)] });
  const commands = new Map([...files.keys()].filter(isSource).map((name) => [name, below(5) === 0 ? pick(['-includeh1.h', '-include h5.h']) : '']));
  return { files, commands, first: new Map() };
}

const EDIT = {
  /** Another header of that name in a folder that comes first, with the other value. */
  first: ({ files, first }) => { const name = pick(HEADERS); const made = `out/${path.basename(name)}`; if (!first.delete(made)) first.set(made, { ...files.get(name), on: 1 - files.get(name).on }); return `${made} ${first.has(made) ? 'made' : 'gone'}`; },
  toggle: ({ files }) => { const name = pick(HEADERS); files.get(name).on = 1 - files.get(name).on; return `${name} on ${files.get(name).on}`; },
  include: ({ files }) => {
    const name = pick([...files.keys()]);
    const header = pick(isSource(name) ? HEADERS : HEADERS.slice(0, Math.max(1, HEADERS.indexOf(name))));
    if (header === name) return 'nothing';
    const { includes } = files.get(name);
    const at = includes.findIndex((each) => each.header === header);
    if (at < 0) includes.splice(below(includes.length + 1), 0, include(header)); else includes.splice(at, 1);
    return `${name} ${at < 0 ? 'with' : 'without'} ${header}`;
  },
  body: ({ files }) => { const name = `s${below(6)}.cpp`; files.get(name).asks[below(3)] = below(8); return `${name} body`; },
  command: ({ commands }) => { const name = `s${below(6)}.cpp`; if (!commands.delete(name)) commands.set(name, ''); return `${name} ${commands.has(name) ? 'has' : 'lost'} its command`; },
  file: ({ files }) => { const name = pick(HEADERS); files.get(name).gone = !files.get(name).gone; return `${name} ${files.get(name).gone ? 'gone' : 'back'}`; },
};

function textOf(name, { mark, on, includes, asks }) {
  const lines = [...includes.filter(({ early }) => early).map(({ header }) => `#ifdef NEVER\n#include "${path.basename(header)}"\n#endif`), ...includes.map(({ header, way }) => way(path.basename(header)))];
  if (!isSource(name)) lines.push(`#ifndef M${macroOf(name)}`, `#define M${macroOf(name)} ${on}`, '#endif');
  lines.push('#include "target.h"', ...asks.map((macro, at) => `#if defined(M${macro}) && M${macro}\ninline int ${path.basename(name).slice(0, 2)}_${at}() { return target(); }\n#endif`));
  return `${mark ? '\uFEFF' : ''}${lines.join('\n')}\n`;
}

/** Write what is different, so that the other files keep their time. */
function write(root, { files, commands, first }) {
  const put = (name, text) => { const file = path.join(root, name); if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text); };
  put('target.h', '#pragma once\nint target();\n');
  put('target.cpp', '#include "target.h"\nint target() { return 1; }\n');
  for (const [name, file] of files) { if (file.gone) fs.rmSync(path.join(root, name), { force: true }); else put(name, textOf(name, file)); }
  for (const name of HEADERS.map((each) => `out/${path.basename(each)}`)) { if (first.has(name)) put(name, textOf(name, first.get(name))); else fs.rmSync(path.join(root, name), { force: true }); }
  put('compile_commands.json', JSON.stringify(['target.cpp', ...commands.keys()].map((file) => ({ directory: root, file, command: `clang++ -std=c++17 -Iout -I. -Ibuild ${commands.get(file) ?? ''} -c ${file}` }))));
}

const roots = [];
const workers = new Set();
function folder(project) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'apg-index-random-')));
  roots.push(root);
  for (const each of ['build', 'out']) fs.mkdirSync(path.join(root, each));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { windowsHide: true });
  git('init', '-q');
  git('commit', '-qm', 'x', '--allow-empty');
  write(root, project);
  return root;
}

function worker(repoRoot) {
  const child = spawn(process.execPath, [APG, 'provide'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ended = new Promise((done) => { child.once('close', done); });
  const made = {
    end: () => { workers.delete(made); child.stdin.end(); return ended; },
    calls: async () => {
      for (;;) {
        child.stdin.write(`${JSON.stringify({ id: '1', call: 'references', repoRoot, args: { file: 'target.h', line: 2, col: 5 } })}\n`);
        const { value, problem } = JSON.parse((await lines.next()).value);
        if (!value?.evidence) throw new Error(problem);
        if (value.evidence.ready) return value.references.map((r) => `${r.path}:${r.range.start.line}`).filter((at) => !at.startsWith('target')).sort();
      }
    },
  };
  workers.add(made);
  return made;
}

/**
 * What a new index has for each source alone, together. A header can mean something else in each source, and clangd keeps one
 * of those: any is right that some source has. A call in a source has one right answer.
 */
async function rightCalls(project) {
  const answers = await Promise.all(['target.cpp', ...project.commands.keys()].map(async (source) => {
    const fresh = worker(folder({ ...project, commands: new Map([...project.commands].filter(([name]) => name === source)) }));
    try { return await fresh.calls(); } finally { await fresh.end(); }
  }));
  return [...new Set(answers.flat())].sort();
}
const inSources = (calls) => calls.filter((at) => isSource(at.split(':')[0]));

afterEach(async () => {
  await Promise.all([...workers].map((each) => each.end()));
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe.skipIf(!clangdAvailable)('the stored index after random edits (real clangd)', () => {
  it.each(Array.from({ length: PROJECTS }, (_, at) => at))('★★★ answers like a new one (project %i)', async () => {
    const project = randomProject();
    const root = folder(project);
    let running = worker(root);
    const done = [];
    let calls = 0;
    await running.calls();
    for (let n = 0; n < EDITS; n += 1) {
      done.push(EDIT[pick(Object.keys(EDIT))](project));
      write(root, project);
      if (below(5) === 0) { await running.end(); running = worker(root); done.push('a new worker'); }
      const right = await rightCalls(project);
      const answer = await running.calls();
      expect(inSources(answer), done.join('; ')).toEqual(inSources(right));
      expect(answer.filter((at) => !right.includes(at)), `calls that no source has, after ${done.join('; ')}`).toEqual([]);
      calls += right.length - inSources(right).length;
    }
    expect(calls, 'CONTROL: there were calls in headers').toBeGreaterThan(0);
  }, 60_000 + EDITS * 10_000);
});
