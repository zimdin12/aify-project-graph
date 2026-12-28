import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HIDDEN_FULL_TOOL_NAMES } from '../../../mcp/stdio/hidden-tools.js';
import { TOOLS } from '../../../mcp/stdio/tools/schema.js';

// Docs that state a verb count kept drifting from the profile sets in
// server.js: the always-loaded session-start skill claimed a "default 16-verb
// tools/list" and a "30 verbs" full profile while the real numbers were 17 and
// 31, and server-instructions.js said "~15". Three surfaces, three different
// wrong answers to one question an agent uses to decide whether a verb it
// cannot see is missing or merely unlisted.
//
// A hand-written count is a stand-in for a set that is right here in the repo.
// This test removes the option of it drifting: any prose that names a verb
// count must agree with the code that produces the listing.

const REPO = join(import.meta.dirname, '..', '..', '..');
const SERVER = readFileSync(join(REPO, 'mcp', 'stdio', 'server.js'), 'utf8');

function nameSet(constName) {
  const start = SERVER.indexOf(`const ${constName}`);
  if (start < 0) throw new Error(`${constName} not found in server.js`);
  const open = SERVER.indexOf('[', start);
  const close = SERVER.indexOf(']', open);
  return [...SERVER.slice(open, close).matchAll(/'([a-z_0-9]+)'/g)].map(m => m[1]);
}

function actualCounts() {
  // HIDDEN_FULL_TOOL_NAMES is IMPORTED, not scraped. It moved to its own module on
  // 2026-08-11 so the deprecation probe could derive from the same source, and this
  // test broke on the move — the third source-grep case that day to fire on a
  // refactor while the behaviour was unchanged or better. The scrape survives for the
  // other three sets because they still live in server.js and a real import of
  // server.js would start a stdio server inside the test process; that is a
  // known weakness, declared rather than hidden.
  const hidden = HIDDEN_FULL_TOOL_NAMES;
  // ★ NO LONGER SCRAPED. This used to regex `name:` out of server.js source, and the comment
  // above called that "a known weakness, declared rather than hidden" — it then fired on the
  // 2026-08-12 extraction of the TOOLS array into tools/schema.js, exactly as predicted, with
  // the behaviour unchanged (tools/list payload digest byte-identical before and after).
  //
  // ⇒ The extraction REMOVES the weakness rather than relocating it: `tools/schema.js` is
  // declarations plus imports and starts no server, so the real array can be imported. The
  // test now reads the same object the server dispatches from, and a future move of that file
  // is a resolution error at import time rather than a silent count of zero.
  const all = [...new Set(TOOLS.map((t) => t.name))];
  return {
    total: all.length,
    full: all.filter(n => !hidden.has(n)).length,
    default: nameSet('DEFAULT_TOOL_NAMES').length,
    lean: nameSet('LEAN_TOOL_NAMES').length,
  };
}

// Each entry: a file, and the counts its prose asserts. Add a row when a doc
// starts naming a number — do NOT add a number to a doc without a row here.
const CLAIMS = [
  { file: 'mcp/stdio/server-instructions.js', profile: 'default', re: /FOCUSED default \((\d+) verbs\)/ },
];

describe('documented verb counts match the server profiles', () => {
  const actual = actualCounts();

  it('parses the profile sets out of server.js', () => {
    // Guards the parser itself: if server.js is restructured so these come back
    // zero, every assertion below would trivially "pass" against a doc that
    // also said zero.
    expect(actual.total).toBeGreaterThan(30);
    expect(actual.full).toBeGreaterThan(actual.default);
    expect(actual.default).toBeGreaterThan(actual.lean);
    expect(actual.lean).toBeGreaterThan(0);
  });

  for (const { file, profile, re } of CLAIMS) {
    it(`${file} states the real ${profile} count`, () => {
      const text = readFileSync(join(REPO, file), 'utf8');
      const m = text.match(re);
      expect(m, `no ${profile} count matched ${re} in ${file}`).toBeTruthy();
      expect(Number(m[1])).toBe(actual[profile]);
    });
  }
});
