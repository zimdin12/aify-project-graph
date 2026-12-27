// The files a language server is held against at every question. That a running server then answers right is tested with
// real servers in tests/integration/code-intel/pyright-real.test.js and clangd-index-setup-real.test.js.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allSourceFiles, changedBetween, editedBetween, fingerprint, sourceFiles } from '../../../mcp/stdio/code-intel/source-files.js';

let dir;
const write = (file, text = 'x') => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const names = (files) => [...files].map((file) => path.relative(dir, file).replaceAll('\\', '/')).sort();
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-source-files-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('the source files of a project', () => {
  it('are those of the language, without ignored folders', () => {
    for (const file of ['a.py', 'sub/b.pyi', 'c.cpp', 'sub/d.H', 'node_modules/e.py', 'build-x/f.cpp', 'g.txt', 'h.inl', 'i.inc', 'j.ipp']) write(file);
    expect(names(sourceFiles(dir, 'python').keys())).toEqual(['a.py', 'sub/b.pyi']);
    expect(names(sourceFiles(dir, 'cpp').keys())).toEqual(['c.cpp', 'h.inl', 'i.inc', 'j.ipp', 'sub/d.H']);
  });

  it('are also those in ignored folders for a start, such as headers a build generates', () => {
    for (const file of ['a.cpp', 'build/gen/version.h', '.git/b.h', 'node_modules/c.h', '.aify-graph/d.h']) write(file);
    expect(names(allSourceFiles(dir, 'cpp').keys())).toEqual(['a.cpp', 'build/gen/version.h']);
  });

  it('name an edited file, and neither a new nor a removed one', () => {
    for (const file of ['same.py', 'edited.py', 'removed.py']) write(file);
    const before = sourceFiles(dir, 'python');
    write('edited.py', 'longer');
    write('new.py');
    fs.rmSync(path.join(dir, 'removed.py'));
    expect(names(editedBetween(before, sourceFiles(dir, 'python')))).toEqual(['edited.py']);
    expect(names(changedBetween(before, sourceFiles(dir, 'python'))), 'and all three as changed').toEqual(['edited.py', 'new.py', 'removed.py']);
  });

  it('see an edit that keeps the size', () => {
    write('a.py', 'one');
    const before = sourceFiles(dir, 'python');
    write('a.py', 'two');
    fs.utimesSync(path.join(dir, 'a.py'), new Date(), new Date(Date.now() + 5000));
    expect(names(editedBetween(before, sourceFiles(dir, 'python')))).toEqual(['a.py']);
  });

  it('have one fingerprint in any order, and another one after an edit', () => {
    write('a.py'); write('b.py');
    const files = sourceFiles(dir, 'python');
    expect(fingerprint(new Map([...files].reverse()))).toBe(fingerprint(files));
    write('a.py', 'longer');
    expect(fingerprint(sourceFiles(dir, 'python'))).not.toBe(fingerprint(files));
  });
});
