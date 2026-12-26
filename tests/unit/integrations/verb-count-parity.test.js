import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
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
  { file: 'README.md', profile: 'full', re: /lists \*\*(\d+) verbs\*\*/ },
  { file: 'README.md', profile: 'lean', re: /the (\d+)-verb planning core/ },
  // The install section states the same two counts in different words, and both
  // were wrong while the rows above were right — a count is only as safe as the
  // number of phrasings this list knows about.
  { file: 'README.md', profile: 'lean', re: /exposes (\d+) visible verbs/ },
  { file: 'README.md', profile: 'default', re: /focused `default` profile\*\* \((\d+) verbs\)/ },
  // The per-runtime install docs are what a NEW user follows, so a wrong count
  // here is the first thing they learn. All four carried the pre-gating numbers.
  { file: 'install.codex.md', profile: 'lean', re: /\((\d+) visible verbs:/ },
  { file: 'install.codex.md', profile: 'full', re: /full surface \((\d+) verbs listed/ },
  { file: 'install.cursor.md', profile: 'lean', re: /\((\d+) visible verbs\)/ },
  { file: 'install.cursor.md', profile: 'full', re: /full surface \((\d+) verbs listed/ },
  { file: 'install.hermes.md', profile: 'lean', re: /\((\d+) visible verbs:/ },
  { file: 'install.opencode.md', profile: 'lean', re: /\((\d+) visible verbs:/ },
  { file: 'mcp/stdio/server-instructions.js', profile: 'default', re: /FOCUSED default \((\d+) verbs\)/ },
  {
    file: 'integrations/claude-code/skill/references/workflow.md',
    profile: 'default',
    re: /used \d+ verbs out of (\d+)/,
  },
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

  it('install.hermes.md resolves HERMES_HOME to one directory throughout', () => {
    // The doc set the SAME variable to two different defaults: the MCP-config
    // step used $HOME/.hermes, the skills step used $HOME/.config/hermes. Both
    // halves "worked", so following it end-to-end left the MCP server running
    // and every skill installed where Hermes never looks — a silent no-op that
    // reads as success. Found only because a stale skill survived an update
    // that reported itself complete.
    const text = readFileSync(join(REPO, 'install.hermes.md'), 'utf8');
    const defaults = new Set(
      [...text.matchAll(/HERMES_HOME:-([^}"']+)/g)].map((m) => m[1].trim()),
    );
    expect([...defaults], 'HERMES_HOME must have one default').toHaveLength(1);
    // And it must be the home that actually holds config.yaml.
    expect([...defaults][0]).toBe('$HOME/.hermes');
  });

  // The skills say which toolset lists a verb. The old text said --toolset=full lists them all; it leaves out four.
  it.each(['skill/SKILL.md', 'skills/cpp-inner-loop/SKILL.md'])('%s names a toolset that really lists each verb', (rel) => {
    const listed = (profile) => {
      const input = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`;
      const { stdout } = spawnSync(process.execPath, ['mcp/stdio/server.js', `--toolset=${profile}`],
        { cwd: REPO, encoding: 'utf8', input, timeout: 10_000, windowsHide: true, env: { ...process.env, APG_MCP_TOOLS: '' } });
      return JSON.parse(stdout.trim().split('\n').at(-1)).result.tools.map((t) => t.name);
    };
    const rows = readFileSync(join(REPO, 'integrations', 'claude-code', rel), 'utf8')
      .split('| Not listed by default | Listed with |\n|---|---|\n')[1].split('\n\n')[0].trim().split('\n')
      .map((row) => { const [, verbs, where] = row.split('|'); return { verbs: verbs.match(/\w+/gu), profile: /--toolset=([\w-]+)/u.exec(where)?.[1] }; });
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const byDefault = listed('default');
    expect(byDefault).toContain('code_intel_references');
    for (const { verbs, profile } of rows) {
      expect(verbs.filter((v) => byDefault.includes(v)), 'called unlisted, but the default lists it').toEqual([]);
      const where = profile ? [profile] : ['full', 'lean', 'code-intel'];
      const found = verbs.filter((v) => where.some((name) => listed(name).includes(v)));
      expect(found, profile ? `--toolset=${profile}` : 'said to be in no toolset').toEqual(profile ? verbs : []);
    }
  });

  it('the always-loaded session-start skill names no verb count at all', () => {
    // This one is stricter than the rows above on purpose. The root SKILL.md is
    // read at the start of every session, so a stale number there is both the
    // most expensive to be wrong and the least likely to be re-read carefully.
    // It now says "whatever your tools/list shows" instead — keep it that way.
    const skill = readFileSync(
      join(REPO, 'integrations', 'claude-code', 'skill', 'SKILL.md'),
      'utf8',
    );
    const offenders = [...skill.matchAll(/\b(\d+)[- ]verbs?\b/g)].map(m => m[0]);
    expect(offenders).toEqual([]);
  });
});
