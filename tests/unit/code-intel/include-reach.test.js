// Which files a changed C++ file can reach. Missing one leaves an old part of clangd's index in use, with its old calls and
// "ready". The real clangd is in tests/integration/code-intel/clangd-index-setup-real.test.js.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readIncludes, reachOf } from '../../../mcp/stdio/code-intel/include-reach.js';

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-include-reach-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** The names reached from `changed` in a project of these files (name to text), or null. Every .cpp has a command. */
function reached(changed, texts, options = {}) {
  for (const [name, text] of Object.entries(texts)) fs.writeFileSync(path.join(dir, name), text);
  const names = reachOf([path.join(dir, changed)], { led: [], recorded: [], files: new Map(Object.keys(texts).map((name) => [path.join(dir, name), readIncludes(path.join(dir, name))])), texts: () => Object.values(texts),
    compiled: Object.keys(texts).filter((name) => name.endsWith('.cpp')), ...options });
  return names && [...names].sort();
}
const OTHER = { 'other.cpp': '#include "far.h"\n', 'far.h': '' };
const CHANGED = { led: ['a.cpp'] };

describe('the files a changed file can reach', () => {
  it('are the files that include it, directly or through others, and what those include after it', () => {
    expect(reached('mode.h', { ...OTHER, 'mode.h': '', 'between.h': '#include "mode.h"\n', 'a.cpp': '#include "between.h"\n#include "after.h"\n', 'after.h': '#include "deep.inl"\n', 'deep.inl': '' }))
      .toEqual(['a.cpp', 'after.h', 'between.h', 'deep.inl', 'mode.h']);
  });

  it('are not what comes before it, nor headers from outside the project', () => {
    expect(reached('mode.h', { 'mode.h': '#include "inside.h"\n', 'inside.h': '', 'before.h': '', 'after.h': '', 'a.cpp': '#include "before.h"\n#include "mode.h"\n#include <vector>\n#include "after.h"\n' }))
      .toEqual(['a.cpp', 'after.h', 'mode.h']);
  });

  it('are also what comes before it in one file and after it in another', () => {
    expect(reached('mode.h', { 'mode.h': '', 'x.h': '', 'both.h': '#include "x.h"\n#include "mode.h"\n', 'a.cpp': '#include "mode.h"\n#include "both.h"\n' }))
      .toEqual(['a.cpp', 'both.h', 'mode.h', 'x.h']);
  });

  it('are not found through a file that nothing compiles, such as the unity file of a build', () => {
    const files = { 'a.cpp': '', 'b.cpp': '', 'unity.cxx': '#include "a.cpp"\n#include "b.cpp"\n' };
    expect(reached('a.cpp', files)).toEqual(['a.cpp']);
    expect(reached('a.cpp', files, { compiled: ['unity.cxx'] }), 'CONTROL: one that is compiled').toEqual(['a.cpp', 'b.cpp', 'unity.cxx']);
  });

  it.each([
    ['another folder and case in the name', '#include "../x\\Mode.H"\n'],
    ['angle brackets', '#  include <x/mode.h>\n'],
    ['a line that goes on', '#include \\\n  "mode.h"\n'],
    ['comments around it', '/* a\n b */ # /* c */ include /* d */ "mode.h"\n'],
    ['a byte order mark', '\uFEFF#include "mode.h"\n'],
    ['include_next', '#include_next <mode.h>\n'],
    ['a question whether it is there', '#if __has_include("mode.h")\n#endif\n'],
    ['the name in a macro', '#define MODE "x/mode.h"\n#include MODE\n'],
  ])('are found with %s', (_, line) => {
    expect(reached('mode.h', { ...OTHER, 'mode.h': '', 'a.cpp': line })).toEqual(['a.cpp', 'mode.h']);
  });

  it('are not found through a comment that speaks of including', () => {
    const files = { ...OTHER, 'mode.h': '', 'a.cpp': '// needs #include support (worldbuf)\nint a; // see mode.h\n' };
    expect(reached('mode.h', files)).toEqual(['mode.h']);
  });
});

describe('when its own text before the last include changed, or it is gone, they are', () => {
  it('also the ones it includes: it can switch code in them on', () => {
    const files = { ...OTHER, 'a.cpp': '#define ON\n#include "body.inl"\n', 'body.inl': '' };
    expect(reached('a.cpp', files), 'CONTROL: only the rest of it changed').toEqual(['a.cpp']);
    expect(reached('a.cpp', files, CHANGED)).toEqual(['a.cpp', 'body.inl']);
  });

  it('and the ones it included before, by its earlier names or by what clangd recorded', () => {
    const files = { ...OTHER, 'a.cpp': '', 'body.inl': '#include "deep.inl"\n', 'deep.inl': '' };
    expect(reached('a.cpp', files, CHANGED), 'CONTROL: nothing tells of it').toEqual(['a.cpp']);
    expect(reached('a.cpp', files, { ...CHANGED, past: [['a.cpp', ['body.inl']]] })).toEqual(['a.cpp', 'body.inl', 'deep.inl']);
    expect(reached('a.cpp', files, { ...CHANGED, recorded: [['file:///r/a.cpp', ['file:///r/body.inl']]] })).toEqual(['a.cpp', 'body.inl', 'deep.inl']);
  });
});

describe('what clangd recorded', () => {
  it('leads through files that are not among those of the project, and through a name with a space', () => {
    const files = { ...OTHER, 'the mode.h': '', 'a.cpp': '' };
    expect(reached('the mode.h', files, { recorded: [['file:///r/a.cpp', ['file:///r/list.def']], ['file:///r/list.def', ['file:///r/the%20mode.h']]] }))
      .toEqual(['a.cpp', 'list.def', 'the mode.h']);
  });
});

describe('nothing is known', () => {
  const FILES = { ...OTHER, 'mode.h': '', 'a.cpp': '#include "mode.h"\n' };

  it('without clangd\'s record', () => { expect(reached('mode.h', FILES, { recorded: null })).toBeNull(); });

  it('when an option names one of the files: who gets it is not worked out', () => {
    expect(reached('mode.h', FILES, { options: ['-includeC:/r/Mode.h'] })).toBeNull();
    expect(reached('mode.h', FILES, { options: ['-includeC:/r/a.cpp'] }), 'also one that leads to the changed file').toBeNull();
    expect(reached('mode.h', FILES, { options: ['-includeC:/r/far.h'] }), 'CONTROL: another file').toEqual(['a.cpp', 'mode.h']);
  });

  it.each([
    ['is put together', { 'a.cpp': '#include NAME(mode)\n' }],
    ['a definition puts together', { 'a.cpp': '#include MODE\n', 'far.h': '#define MODE NAME(mode)\n' }],
    ['an option defines', { 'a.cpp': '#include MODE\n' }, ['-DMODE=<mode.h>x']],
  ])('of an include by a macro that %s, so that file counts for every change', (_, files, options = []) => {
    expect(reached('mode.h', { ...FILES, ...files }, { options: options.map((text) => text.replace('mode.h', 'other')) })).toContain('a.cpp');
    expect(reached('mode.h', { ...FILES, 'a.cpp': '#include MODE\n' }), 'CONTROL: a macro that nothing defines').toEqual(['mode.h']);
  });
});

describe('the lead of a file', () => {
  const lead = (text) => { fs.writeFileSync(path.join(dir, 'a.cpp'), text); return readIncludes(path.join(dir, 'a.cpp')).lead; };
  it('ends with its last include', () => {
    expect(lead('// one\n#include "a.h"\nint body;\n#include "b.h"\nint more;\n#define X 1\n')).toBe('// one\n#include "a.h"\nint body;\n#include "b.h"');
    expect(lead('int body;\n#define X 1\n')).toBe('');
  });
});
