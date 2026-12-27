// An index clangd built with another setup must not answer: on a real project one from before the Microsoft headers were
// found gave 1 use of 10 and said ready, for months, because the source files had not changed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashOfFlags } from '../../../mcp/stdio/code-intel/clangd-index-setup.js';
import { prepareCompileDb } from '../../../mcp/stdio/code-intel/compile-db.js';
import { buildClangdSpawn } from '../../../mcp/stdio/code-intel/resolve-clangd.js';

let dir;
let clangd;
const databaseDir = () => path.join(dir, '.aify-graph', 'code-intel');
const shard = () => path.join(databaseDir(), '.cache', 'clangd', 'index', 'a.cpp.0123.idx');
const storeIndex = () => { fs.mkdirSync(path.dirname(shard()), { recursive: true }); fs.writeFileSync(shard(), 'built earlier'); };
/** The start of clangd for one question, as the live verbs and a collection make it. */
const start = ({ include = 'C:/msvc/include', flagsHash = 'flags' } = {}) => buildClangdSpawn({
  compileDb: { found: true, normalizedDir: databaseDir(), flagsHash }, env: { INCLUDE: include }, detect: () => ({ available: false }) });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-index-setup-'));
  clangd = path.join(dir, 'clangd.exe');
  fs.writeFileSync(clangd, 'one');
  vi.stubEnv('APG_CLANGD', clangd);
  storeIndex();
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('the index clangd stored', () => {
  it('is thrown away when nothing says how it was built, and kept from then on', () => {
    start();
    expect(fs.existsSync(shard())).toBe(false);
    storeIndex();
    start();
    expect(fs.existsSync(shard()), 'the same setup: rebuilding at every start would cost minutes').toBe(true);
    expect(fs.readdirSync(path.join(databaseDir(), '.cache', 'clangd')).filter((n) => n.startsWith('index-old'))).toEqual([]);
  });

  it.each([
    ['other include paths', () => start({ include: 'C:/other/include' })],
    ['no include paths any more', () => start({ include: '' })],
    ['other compile flags', () => start({ flagsHash: 'others' })],
    ['another clangd', () => { fs.writeFileSync(clangd, 'a newer one'); start(); }],
  ])('is thrown away with %s', (_, change) => {
    start();
    storeIndex();
    change();
    // Without include paths a PC with Visual Studio finds its own, so that case is a change there too.
    expect(fs.existsSync(shard())).toBe(false);
  });

  it('stops the start when it cannot be replaced, and is tried again the next time', () => {
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); });
    expect(() => start()).toThrow(/built with another setup and could not be replaced \(EPERM\)/u);
    expect(fs.existsSync(shard())).toBe(true);
    rename.mockRestore();
    start();
    expect(fs.existsSync(shard())).toBe(false);
  });
});

describe('the hash of the compile flags', () => {
  const entry = (file, flags = '/std:c++20', more = '') => ({ directory: 'C:/r/build', file: `C:/r/${file}`,
    command: `clang-cl.exe /nologo ${flags} /FoCMakeFiles\\app.dir\\${file.replaceAll('/', '\\')}.obj /FdCMakeFiles\\app.dir\\ ${more} -c -- C:\\r\\${file.replaceAll('/', '\\')}` });
  it('stays the same for one more file with the same flags', () => {
    expect(hashOfFlags([entry('a.cpp'), entry('b/c.cpp')])).toBe(hashOfFlags([entry('a.cpp')]));
    expect(hashOfFlags([{ file: '/r/a.cpp', arguments: ['g++', '-O2', '-o', 'a.o', '-c', '/r/a.cpp'] }, { file: '/r/b.cpp', arguments: ['g++', '-O2', '-o', 'b.o', '-c', '/r/b.cpp'] }]))
      .toBe(hashOfFlags([{ file: '/r/a.cpp', arguments: ['g++', '-O2', '-o', 'a.o', '-c', '/r/a.cpp'] }]));
  });
  it.each([['a language version', '/std:c++17', ''], ['an include path', '/std:c++20', '-IC:\\deps'], ['a flag that begins with -o', '/std:c++20', '-openmp']])('changes with %s', (_, flags, more) => {
    expect(hashOfFlags([entry('a.cpp', flags, more)])).not.toBe(hashOfFlags([entry('a.cpp')]));
  });
  it('comes with a prepared compile database', () => {
    fs.writeFileSync(path.join(dir, 'a.cpp'), 'int a;\n');
    const write = (flag) => { fs.writeFileSync(path.join(dir, 'compile_commands.json'), JSON.stringify([{ directory: dir, file: path.join(dir, 'a.cpp'), command: `clang++ ${flag} -c a.cpp` }])); return prepareCompileDb({ projectRoot: dir }).flagsHash; };
    const first = write('-DA');
    expect(first).toMatch(/^[0-9a-f]{16}$/u);
    expect(write('-DB')).not.toBe(first);
  });
});
