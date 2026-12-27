// Which files a changed C++ file can reach. Missing one leaves an old part of clangd's index in use, with its old calls and
// "ready". The real clangd is in tests/integration/code-intel/clangd-index-setup-real.test.js.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { leadOf, reachOf } from '../../../mcp/stdio/code-intel/include-reach.js';

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-include-reach-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** The names reached from `changed` in a project of these files (name to text). */
function reached(changed, texts, options = {}) {
  for (const [name, text] of Object.entries(texts)) fs.writeFileSync(path.join(dir, name), text);
  return [...reachOf([path.join(dir, changed)], { files: Object.keys(texts).map((name) => path.join(dir, name)), compiled: Object.keys(texts).filter((name) => name.endsWith('.cpp')), ...options })].sort();
}
const OTHER = { 'other.cpp': '#include "far.h"\n', 'far.h': '' };

describe('the files a changed file can reach', () => {
  it('are the files that include it, directly or through others, and what those include', () => {
    expect(reached('mode.h', { ...OTHER, 'mode.h': '', 'between.h': '#include "mode.h"\n', 'a.cpp': '#include "between.h"\n#include "after.h"\n', 'after.h': '#include "deep.inl"\n', 'deep.inl': '' }))
      .toEqual(['a.cpp', 'after.h', 'between.h', 'deep.inl', 'mode.h']);
  });

  it('are not found through a file that nothing compiles, such as the unity file of a build', () => {
    const files = { 'a.cpp': '', 'b.cpp': '', 'unity.cxx': '#include "a.cpp"\n#include "b.cpp"\n' };
    expect(reached('a.cpp', files)).toEqual(['a.cpp']);
    expect(reached('a.cpp', files, { compiled: ['unity.cxx'] }), 'CONTROL: one that is compiled').toEqual(['a.cpp', 'b.cpp', 'unity.cxx']);
  });

  it('are not found through a comment that speaks of an include', () => {
    const files = { ...OTHER, 'mode.h': '', 'a.cpp': '// needs #include support(worldbuf)\n/* see #include "mode.h" */\nint a; // #include "mode.h"\n' };
    expect(reached('mode.h', files)).toEqual(['mode.h']);
  });

  it('are not what comes before it, nor headers from outside the project', () => {
    expect(reached('mode.h', { 'mode.h': '#include "inside.h"\n', 'inside.h': '', 'before.h': '', 'after.h': '', 'a.cpp': '#include "before.h"\n#include "mode.h"\n#include <vector>\n#include "after.h"\n' }, { led: [] }))
      .toEqual(['a.cpp', 'after.h', 'mode.h']);
  });

  it('are also what comes before it in one file and after it in another', () => {
    expect(reached('mode.h', { 'mode.h': '', 'x.h': '', 'both.h': '#include "x.h"\n#include "mode.h"\n', 'a.cpp': '#include "mode.h"\n#include "both.h"\n' }))
      .toEqual(['a.cpp', 'both.h', 'mode.h', 'x.h']);
  });

  it('are the ones it includes when its text before them changed: it can switch code in them on', () => {
    const files = { ...OTHER, 'a.cpp': '#define ON\n#include "body.inl"\n', 'body.inl': '' };
    expect(reached('a.cpp', files)).toEqual(['a.cpp', 'body.inl']);
    expect(reached('a.cpp', files, { led: [] })).toEqual(['a.cpp']);
  });

  it('that text ends with the last include', () => {
    const lead = (text) => { fs.writeFileSync(path.join(dir, 'a.cpp'), text); return leadOf(path.join(dir, 'a.cpp')); };
    expect(lead('// one\n#include "a.h"\nint body;\n#include "b.h"\nint more;\n')).toBe('// one\n#include "a.h"\nint body;\n#include "b.h"');
    expect(lead('int body;\n')).toBe('');
  });

  it.each([
    ['another folder and case in the name', '#include "../x\\Mode.H"\n'],
    ['angle brackets', '#  include <x/mode.h>\n'],
    ['a line that goes on', '#include \\\n  "mode.h"\n'],
    ['comments around it', '/* a\n b */ # /* c */ include /* d */ "mode.h"\n'],
    ['include_next', '#include_next <mode.h>\n'],
    ['a question whether it is there', '#if __has_include("mode.h")\n#endif\n'],
  ])('are found with %s', (_, line) => {
    expect(reached('mode.h', { ...OTHER, 'mode.h': '', 'a.cpp': line })).toEqual(['a.cpp', 'mode.h']);
  });

  it('are found through a macro: the file it names, and every file when that cannot be read', () => {
    const files = { ...OTHER, 'mode.h': '', 'a.cpp': '#include MODE\n', 'config.h': '' };
    const none = ['mode.h'];
    expect(reached('mode.h', files), 'CONTROL: nothing defines it').toEqual(none);
    expect(reached('mode.h', { ...files, 'config.h': '#define MODE "x/mode.h"\n' })).toEqual(['a.cpp', 'mode.h']);
    expect(reached('mode.h', { ...files, 'config.h': '#define MODE "far.h"\n' })).toEqual(none);
    const all = expect.arrayContaining(['a.cpp', 'mode.h']);
    expect(reached('mode.h', { ...files, 'config.h': '#define MODE NAME(mode)\n' })).toEqual(all);
    expect(reached('mode.h', { ...files, 'a.cpp': '#include NAME(mode)\n' })).toEqual(all);
    expect(reached('mode.h', files, { defined: (macro) => macro === 'MODE' }), 'defined by a command').toEqual(all);
  });

  it('are found through a header that the command includes, also one outside the project', () => {
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'pch.hxx'), '#include "mode.h"\n');
    expect(reached('mode.h', { ...OTHER, 'mode.h': '', 'a.cpp': '' }, { forced: [[path.join(dir, 'a.cpp'), path.join(outside, 'pch.hxx')]] }))
      .toEqual(['a.cpp', 'mode.h', 'pch.hxx']);
  });
});
