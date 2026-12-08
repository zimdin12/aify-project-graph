// #22 (a0): a .rs file is refused as an unsupported language before any process starts.
//
// No language server handles Rust here. The six live verbs already refuse an unmapped extension (#6), but analyze and
// collect fell back to cpp when the file mapped to nothing: collect started a clangd collection for a Rust file, and
// analyze answered "requires explicit C/C++ files" instead of naming the real reason. Each verb's process starter is
// stubbed and counted; a .cpp control shows the same call does reach it.
import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codeIntelAnalyze } from '../../../mcp/stdio/query/verbs/code_intel_analyze.js';
import { graphCollectCodeIntel } from '../../../mcp/stdio/query/verbs/collect_code_intel.js';

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'apg-rust-refused-'));
  roots.push(root);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'lib.rs'), 'pub fn area() -> f64 { 1.0 }\n');
  writeFileSync(join(root, 'src', 'a.cpp'), 'int f() { return 1; }\n');
  const dir = root.replaceAll('\\', '/');
  writeFileSync(join(root, 'compile_commands.json'),
    JSON.stringify([{ directory: dir, command: 'clang++ -std=c++17 -c src/a.cpp -o a.o', file: 'src/a.cpp' }]));
  return root;
}

// A process starter that records each call and hands back a child that exits at once with no output.
function countingSpawn() {
  const calls = [];
  const spawn = (command, args) => {
    calls.push([command, ...args]);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('close', 0));
    return child;
  };
  return { spawn, calls };
}

// A collector that records each request and answers with a failed collection, so nothing is imported afterwards.
function countingCollect() {
  const calls = [];
  const collect = async (req) => {
    calls.push(req);
    return { schema_version: '0.2', status: 'error', provider: 'stub', errors: [{ code: 'stub', message: 'not run' }], records: [] };
  };
  return { collect, calls };
}

const codeOf = (out) => out?.errors?.[0]?.code;

describe('code_intel_analyze given a .rs file', () => {
  it('★★★⛔ answers language_unsupported and starts no process', async () => {
    const { spawn, calls } = countingSpawn();
    const out = await codeIntelAnalyze({ repoRoot: repo(), files: ['src/lib.rs'], spawn });
    expect(codeOf(out), JSON.stringify(out)).toBe('language_unsupported');
    expect(out.errors[0].message).toMatch(/\.rs/u);
    expect(calls).toEqual([]);
  });

  it('★★ CONTROL: the same call with a .cpp file starts the analyzer', async () => {
    const { spawn, calls } = countingSpawn();
    const out = await codeIntelAnalyze({ repoRoot: repo(), files: ['src/a.cpp'], spawn });
    expect(calls.length, JSON.stringify(out)).toBe(1);
    expect(calls[0][0]).toBe('clang-tidy');
  });
});

describe('graph_collect_code_intel given a .rs file', () => {
  it('★★★⛔ answers language_unsupported and never reaches the collector', async () => {
    const { collect, calls } = countingCollect();
    const out = await graphCollectCodeIntel({ repoRoot: repo(), scope: 'files', files: ['src/lib.rs'] }, { collect });
    expect(codeOf(out), JSON.stringify(out)).toBe('language_unsupported');
    expect(out.errors[0].message).toMatch(/\.rs/u);
    expect(calls).toEqual([]);
  });

  it('★★ CONTROL: a .cpp file reaches the collector as cpp', async () => {
    const { collect, calls } = countingCollect();
    await graphCollectCodeIntel({ repoRoot: repo(), scope: 'files', files: ['src/a.cpp'] }, { collect });
    expect(calls.map((r) => r.language)).toEqual(['cpp']);
  });

  it('★★ CONTROL: a mixed list (a .rs file and a .cpp file) still reaches the collector as cpp', async () => {
    // The refusal is for a list in which NO file maps to a language; one that does keeps the earlier behaviour.
    const { collect, calls } = countingCollect();
    await graphCollectCodeIntel({ repoRoot: repo(), scope: 'files', files: ['src/lib.rs', 'src/a.cpp'] }, { collect });
    expect(calls.map((r) => r.language)).toEqual(['cpp']);
  });

  it('★★ CONTROL: with no files, the repo-marker default still selects cpp', async () => {
    const { collect, calls } = countingCollect();
    await graphCollectCodeIntel({ repoRoot: repo(), scope: 'all' }, { collect });
    expect(calls.map((r) => r.language)).toEqual(['cpp']);
  });
});
