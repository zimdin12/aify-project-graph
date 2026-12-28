// The `callers` call: only what a language server tied to the declaration is a caller. A link the index made because
// two things share a name is listed apart. The language server is a stand-in here; the real one is in
// tests/integration/code-intel/provider-callers-real.test.js.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { openExistingDb } from '../../../mcp/stdio/storage/db.js';
import { expectAbsentWithLiveMatcher } from '../../helpers/live-matcher.js';
import { answerRequest } from '../../../scripts/lib/provider-requests.mjs';
import { providerReaders } from '../../../scripts/lib/provider-readers.mjs';
import { LIVE_BOUNDS } from '../../../scripts/lib/provider-live.mjs';

const validate = new Ajv2020({ strict: false, allErrors: true }).compile(JSON.parse(
  readFileSync(new URL('../../../docs/schemas/provider-answer.v1.schema.json', import.meta.url), 'utf8')));

let repoRoot;
let head;
const git = (...args) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' }).trim();
const FILES = {
  'src/router.js': 'export function split(path) {\n  return [path];\n}\n',
  'src/real.js': "import { split } from './router.js';\nexport function match(p) {\n  const a = split(p);\n  return a.concat(split(p));\n}\nexport const pass = [1].map(split);\n",
  'src/both.js': "import { split } from './router.js';\nexport function both(s) {\n  const [first] = s.split(',');\n  return split(first);\n}\nexport function handOver() {\n  return register(split);\n}\n",
  'src/text.js': "export function words(s) {\n  return s.split(' ');\n}\n",
  'src/more.js': "export function rows(s) {\n  return s.split(',');\n}\n",
  'src/aaa.js': "export function aaa(s) {\n  return s.split('-');\n}\n",
  'src/gear.h': 'inline int turn(int a) { return a; }\n',
  'src/use.cpp': '#include "gear.h"\nint go() { return turn(2); }\n',
  'src/fit.cpp': 'namespace shop::tools {\nint fit(int a) { return a; }\n}\n',
  // The index files these calls as calls to something outside the project: it cannot tie the written name to the function.
  'src/order.cpp': '#include "fit.h"\nint order(int a) {\n  // shop::tools::fit(0)\n  log("shop::tools::fit(1)");\n  return shop::tools::fit(2) + shop::tools::fit(3);\n}\nint first = shop::tools::fit(4);\n',
  'src/library.cpp': `int inside() { return shop::tools::fit(5); }\n${'// padding\n'.repeat(100_000)}`,
  'src/tools.php': '<?php\nnamespace Shop\\Tools;\nfunction fit_order($a) { return $a; }\n',
  'src/desk.php': '<?php\nnamespace Shop;\nfunction desk() {\n  refit_order(1);\n  return \\Shop\\Tools\\fit_order(4);\n}\n',
  'src/motor.h': 'class Motor {\npublic:\n  void ignite(int a);\n  void halt();\n  void halt(int a);\n  void tune();\n  void coast();\n};\nnamespace drive { inline int gauge(int a) { return a; } }\n',
  'src/motor.cpp': '#include "motor.h"\nvoid Motor::ignite(int a) {}\nvoid Motor::halt() {}\nvoid Motor::coast() {}\n',
  'src/sled.js': 'export function coast() {}\n',
  // The class of the header, and one that a function has for itself: two methods, each with its body.
  'src/pulse.h': 'struct Engine { int pulse() { return 1; } };\n',
  'src/pulse.cpp': '#include "pulse.h"\nint useLocal() { struct Engine { int pulse() { return 2; } }; return Engine{}.pulse(); }\n',
  // A declaration beside a body in another class of that name, a body beside a definition, and two classes.
  'src/arm.h': 'struct Arm { int bend(); };\nstruct Cam { int lift() { return 1; } };\nstruct Belt { void slip(); };\n',
  'src/arm.cpp': 'int useArm() { struct Arm { int bend() { return 2; } }; return Arm{}.bend(); }\nint Cam::lift() { return 2; }\nvoid Strap::slip() {}\n',
  'src/beat.h': 'namespace { struct Beat { void tick() {} }; }\n',
  'src/beat.cpp': 'namespace { struct Beat { void tick() {} }; }\n',
  'src/wheel.cpp': 'Wheel::Wheel(int spokes) {}\nPin\n::Pin() {}\ntemplate<typename T> Gear<T>::Gear() {}\nWheel::~Wheel() {}\n',
  'src/dial.cpp': 'struct Dial { void tune() {} };\nnamespace drive { static int gauge(int a) { return a + 1; } }\n',
  // Two of one name, so the index ties a call on an object to neither.
  'src/pace.js': 'export function pace() {}\n',
  'src/heart.js': 'export function pace() {}\n',
  'src/stroll.ts': "import * as far from 'far';\nexport function stroll() { return far.pace(2); }\n",
  'src/slow.ts': "import { pace } from './pace.js';\nexport class Slow extends pace {}\n",
  'src/goal.php': '<?php\nfunction goal() {}\nfunction play() { goal(); }\ngoal();\n',
  'game/law.gd': 'class_name Law\nstatic func law_of(loadout: Dictionary) -> String:\n\treturn "law_of(none)"\n\nfunc _on_pressed() -> void:\n\tpass\n',
  'game/session.gd': 'const Law = preload("res://law.gd")\nvar first := Law.law_of({})\n\nfunc fly(loadout) -> void:\n\tvar law := Law.law_of(loadout) # law_of(again)\n\tif law == "law_of(text)": return\n\tprint(a_law_of(loadout), law_of_all(loadout), Law.law_of)\n\tnext.connect(Law.law_of)\n\t# Law.law_of(loadout) comes later\n',
  'game/ui.gd': 'signal law_of(which: String)\n',
  'game/menu.tscn': '[gd_scene format=3]\n\n[connection signal="pressed" from="Go" to="." method="_on_pressed"]\n',
  'game/pair.gd': '# größer €\nclass Upper:\n\tfunc go(law):\n\t\tlaw._on_pressed()\nclass Lower:\n\tfunc go(law):\n\t\tpass\n',
  'game/zoom.gd': 'func zoom(law):\n\tlaw._on_pressed()\n',
  'tools/run.sh': 'build() {\n  echo hi\n}\nbuild\n',
  'src/twins.js': 'export class Left { run() {} }\nexport class Right { run() {} }\n',
};
/** A reference as the live handler returns it: `length` characters from `col`, 1-based. */
const at = (file, line, col, length = 5) => ({ file, range: { start: { line, col }, end: { line, col: col + length } }, provenance: 'TS_LANGSERVER' });
const REAL = [at('src/real.js', 1, 10), at('src/real.js', 3, 13), at('src/real.js', 4, 19), at('src/real.js', 6, 29),
  at('src/both.js', 1, 10), at('src/both.js', 4, 10), at('src/both.js', 7, 19)];
const serverSays = (referenceLocations, evidence = {}, freshness = evidence.ready === false ? 'stale' : 'fresh') => ({ status: 'ok', freshness, result_state: 'found', definitionSource: 'none',
  referenceLocations, definitionLocations: [], evidence: { ready: true, cause: 'index_population_unattested', ...evidence } });
const LOADING = { ready: false, cause: 'stale_index' };

/** Ask with a stand-in that gives `answers` in turn, the last one again and again. Returns the answer and what it was asked. */
async function ask(args, ...answers) {
  const asked = [];
  const invoke = async (request) => { asked.push(request); return answers[Math.min(asked.length, answers.length) - 1]; };
  const answer = await answerRequest({ request: { call: 'callers', args }, ...providerReaders({ repoRoot, head, invoke }), head });
  expect(validate(answer), JSON.stringify(validate.errors)).toBe(true);
  return { answer, value: answer.value, asked };
}

beforeAll(async () => {
  repoRoot = mkdtempSync(join(tmpdir(), 'apg-provider-callers-'));
  for (const dir of ['src', 'game', 'tools']) mkdirSync(join(repoRoot, dir));
  writeFileSync(join(repoRoot, '.gitignore'), '.aify-graph/\n');
  for (const [path, text] of Object.entries(FILES)) writeFileSync(join(repoRoot, path), text);
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
  head = git('rev-parse', 'HEAD');
  await ensureFresh({ repoRoot });
  const db = openExistingDb(join(repoRoot, '.aify-graph/graph.sqlite'), { readonly: false });
  try {
    const target = db.get("SELECT id FROM nodes WHERE label = 'split' AND type = 'Function'").id;
    db.run("INSERT INTO nodes (id, type, label, file_path) VALUES ('foreign-caller', 'Function', 'foreign', '../outside.cpp')");
    db.run("INSERT INTO edges (from_id, to_id, relation) VALUES ('foreign-caller', $target, 'CALLS')", { target });
    // A second link of one caller, and a link written in another file than the caller's, as a route file makes.
    db.run("INSERT INTO edges (from_id, to_id, relation, source_file, source_line, provenance) SELECT id, $target, 'INVOKES', 'src/router.js', 2, 'INFERRED' FROM nodes WHERE label = 'rows'", { target });
    db.run("INSERT INTO edges (from_id, to_id, relation, source_file, source_line, provenance) SELECT id, $target, 'PASSES_THROUGH', 'src/router.js', 2, 'INFERRED' FROM nodes WHERE label = 'Left'", { target });
    // A link written outside the repository, though the calling function is inside it.
    db.run("INSERT INTO edges (from_id, to_id, relation, source_file, source_line) SELECT id, $target, 'PASSES_THROUGH', '../outside.cpp', 1 FROM nodes WHERE label = 'Right'", { target });
    // The function handed over, not called: the server answers for this line, so it is not an unchecked link.
    db.run("INSERT INTO edges (from_id, to_id, relation, source_file, source_line, provenance) SELECT id, $target, 'PASSES_THROUGH', 'src/both.js', 7, 'EXTRACTED' FROM nodes WHERE label = 'handOver'", { target });
  } finally { db.close(); }
});
afterAll(() => { if (repoRoot) rmSync(repoRoot, { recursive: true, force: true }); });

describe('callers holds what a language server confirmed, and nothing else', () => {
  it('★★★ a call to the built-in of the same name is never a caller, though the index ties it to the function', async () => {
    const { value, asked } = await ask({ symbol: 'split' }, serverSays(REAL));
    expect(value.callers.map(({ from, line }) => [from.name, line])).toEqual([['match', 3], ['both', 4]]);
    expect(value.callers[0]).toMatchObject({ from: { name: 'match', path: 'src/real.js' }, to: { name: 'split' }, type: 'CALLS',
      provenance: 'LSP_VERIFIED', resolution: 'compiler', confidence: null, line: 3, text: 'const a = split(p);', calls: 2 });
    expect(value).toMatchObject({ matched: 2, truncated: false, otherUses: 4, checkedBy: { languageServer: true, problem: null } });
    expect(value.sameName.links.map(({ path, line, text }) => [path, line, text]), 'CONTROL: the index does hold the wrong links').toEqual([
      ['src/router.js', 2, 'return [path];'], ['src/aaa.js', 2, "return s.split('-');"], ['src/more.js', 2, "return s.split(',');"], ['src/text.js', 2, "return s.split(' ');"]]);
    expect(value.sameName).toMatchObject({ matched: 4, files: 4 });
    expect(asked[0], 'asked at the name, not at the start of the line').toMatchObject({ call: 'references', file: 'src/router.js', line: 1, col: 17 });
    expect(asked[0].waitForReadyMs, 'a cold server gets time to read the project').toBeGreaterThan(10_000);
    expect(asked[0].waitForReadyMs, 'and no more than the dashboard waits').toBeLessThanOrEqual(15_000);
  });

  it('★★★ without a language server nobody is a caller, and the answer says nobody looked', async () => {
    const { answer, value } = await ask({ symbol: 'split' }, { status: 'error', errors: [{ code: 'language_server_missing', message: 'not installed' }] });
    expect(answer.ok).toBe(true);
    expect(value).toMatchObject({ callers: [], matched: 0, checkedBy: { languageServer: false, problem: 'not installed' } });
    expect(value.sameName.matched, 'the real calls are among the unchecked, not lost').toBeGreaterThan(value.sameName.links.filter(({ path }) => path === 'src/text.js').length + 1);
  });

  it('★★★ without a server every same-name call is shown up to the limit, and each can be followed further', async () => {
    const none = { status: 'error', errors: [{ code: 'language_unsupported', message: 'no server' }] };
    const all = (await ask({ symbol: 'split' }, none)).value.sameName;
    expect(all.matched, 'CONTROL: more than the five that stand beside checked callers').toBeGreaterThan(5);
    expect(all.links).toHaveLength(all.matched);
    expect((await ask({ symbol: 'split', limit: 6 }, none)).value.sameName).toMatchObject({ matched: all.matched, links: { length: 6 } });
    const words = all.links.find(({ path }) => path === 'src/text.js');
    expect(words.anchor).toEqual({ kind: 'symbol', path: 'src/text.js', name: 'words' });
    expect((await ask({ anchor: words.anchor }, none)).value.target, 'the anchor is a question callers takes').toMatchObject({ name: 'words' });
  });

  it('★★★ a call outside every function is shown, and says that the walk ends there', async () => {
    const none = { status: 'error', errors: [{ code: 'language_unsupported', message: 'no server' }] };
    const { links } = (await ask({ symbol: 'goal' }, none)).value.sameName;
    expect(links.map(({ line, anchor }) => [line, anchor]).sort()).toEqual([[3, { kind: 'symbol', path: 'src/goal.php', name: 'play' }], [4, null]]);
  });

  describe('a call the index could not tie to the function', () => {
    const anchor = { kind: 'symbol', path: 'src/fit.cpp', name: 'fit' };
    const CALLS = [['src/order.cpp', 5, { kind: 'symbol', path: 'src/order.cpp', name: 'order' }], ['src/order.cpp', 7, null]];
    const listed = ({ value }) => value.sameName.links.map((link) => [link.path, link.line, link.anchor]);

    it('★★★ is listed, once a line, with the function it stands in, when no server answers', async () => {
      const db = openExistingDb(join(repoRoot, '.aify-graph/graph.sqlite'), { readonly: true });
      try { expect(db.all("SELECT 1 FROM edges e JOIN nodes n ON n.id = e.to_id WHERE n.label = 'fit' AND n.type = 'Function' AND e.relation = 'CALLS'"), 'CONTROL: the index has no link').toEqual([]); } finally { db.close(); }
      const asked = await ask({ anchor }, { status: 'error', error: 'no clangd' });
      expect(asked.value.checkedBy.languageServer).toBe(false);
      expect(listed(asked)).toEqual(CALLS);
      expect(asked.value.sameName.note).toMatch(/Nothing checked that it is this one/u);
    });

    it('★★★ in PHP too, where a backslash stands before the name', async () => {
      const asked = await ask({ symbol: 'fit_order' });
      expect(listed(asked)).toEqual([['src/desk.php', 5, { kind: 'symbol', path: 'src/desk.php', name: 'desk' }]]);
    });

    it('★★★ a file that holds the name and is not read is named, so nobody takes the list for all', async () => {
      const { value } = await ask({ anchor }, { status: 'error', error: 'no clangd' });
      expect(value.sameName.note).toMatch(/Not read, though the name is in the text: src\/library\.cpp \(too large\)\. Calls there are missing/u);
      expect((await ask({ symbol: 'fit_order' })).value.sameName.note).toMatch(/is this one\.$/u);
    });

    it('★★★ is listed when a ready server found no use, also where an earlier collection confirmed another call', async () => {
      const db = openExistingDb(join(repoRoot, '.aify-graph/graph.sqlite'), { readonly: false });
      const ids = db.get("SELECT (SELECT id FROM nodes WHERE label = 'order' AND type = 'Function') AS caller, (SELECT id FROM nodes WHERE label = 'fit' AND type = 'Function') AS target");
      try {
        db.run("INSERT INTO edges (from_id, to_id, relation, source_file, source_line, provenance) VALUES ($caller, $target, 'CALLS', 'src/order.cpp', 5, 'LSP_VERIFIED')", ids);
        const asked = await ask({ anchor }, serverSays([]));
        expect(asked.value.callers.map(({ from }) => from.name)).toEqual(['order']);
        expect(listed(asked)).toEqual([CALLS[1]]);
      } finally {
        db.run("DELETE FROM edges WHERE from_id = $caller AND to_id = $target AND provenance = 'LSP_VERIFIED'", ids);
        db.close();
      }
    });

    it('★★★ is listed when a server that is ready found no use', async () => {
      const asked = await ask({ anchor }, serverSays([]));
      expect([asked.value.checkedBy.languageServer, asked.value.callers]).toEqual([true, []]);
      expect(listed(asked)).toEqual(CALLS);
    });

    it('★★★ is missing when git cannot read the commit, and the answer says so and keeps the rest', async () => {
      const { value } = await answerRequest({ request: { call: 'callers', args: { symbol: 'split' } }, ...providerReaders({ repoRoot, head: 'no-such-commit', invoke: async () => ({ status: 'error', error: 'no server' }) }), head: 'no-such-commit' });
      expect(value.sameName.links.length).toBeGreaterThan(0);
      expect(value.sameName.note).toMatch(/Only the index's links.*git grep failed.*calls may be missing/u);
    });

    it('is listed from a language that shares the target\'s server, and an import or a base class is no call', async () => {
      const asked = await ask({ symbol: 'pace', file: 'src/pace.js' }, { status: 'error', error: 'no server' });
      expect(listed(asked)).toEqual([['src/stroll.ts', 2, { kind: 'symbol', path: 'src/stroll.ts', name: 'stroll' }]]);
    });

    it('is not listed again when the server named it, or its function', async () => {
      const asked = await ask({ anchor }, serverSays([at('src/order.cpp', 5, 23, 3)], LOADING));
      expect(asked.value.callers.map(({ from }) => from.name)).toEqual(['order']);
      expect(listed(asked)).toEqual([CALLS[1]]);
    });
  });

  it('★★★ Godot: calls the index does not read are taken from the text, each with the function it stands in', async () => {
    const { value } = await ask({ symbol: 'law_of', file: 'game/law.gd' });
    expect([value.callers, value.checkedBy.languageServer]).toEqual([[], false]);
    expect(value.sameName).toMatchObject({ matched: 2, files: 1, links: [
      { path: 'game/session.gd', line: 2, text: 'var first := Law.law_of({})', anchor: null },
      { path: 'game/session.gd', line: 5, text: 'var law := Law.law_of(loadout) # law_of(again)', anchor: { kind: 'symbol', path: 'game/session.gd', name: 'fly' } },
    ] });
    expect(value.sameName.note).toMatch(/reads no calls in GDScript.*nothing checked/u);
  });

  it('★★★ Godot: a scene that connects a signal to a function calls it', async () => {
    const { value } = await ask({ symbol: '_on_pressed' });
    expect(value.sameName.links.map(({ path, line }) => [path, line])).toContainEqual(['game/menu.tscn', 3]);
  });

  it('Godot: the innermost function is named, in full where the file has two of its name, and can be asked next', async () => {
    const { value } = await ask({ symbol: '_on_pressed' });
    const anchors = value.sameName.links.filter(({ path }) => path.endsWith('.gd')).map(({ anchor }) => anchor);
    expect(anchors).toEqual([{ kind: 'symbol', path: 'game/pair.gd', name: 'game.pair.Upper.go' }, { kind: 'symbol', path: 'game/zoom.gd', name: 'zoom' }]);
    expect((await ask({ anchor: anchors[0] })).value.target.lineRange).toEqual([3, 4]);
  });

  it('★★★ a language whose calls nobody reads says that its 0 means nothing', async () => {
    const { value } = await ask({ symbol: 'build' });
    expect(value.sameName).toMatchObject({ matched: 0, links: [] });
    expect(value.sameName.note).toMatch(/reads no calls in Shell, so a 0 here says nothing/u);
  });

  it('beside callers a server confirmed, five same-name calls are shown and all are counted', async () => {
    const { value } = await ask({ symbol: 'split' }, serverSays([REAL[1]]));
    expect(value.checkedBy.languageServer).toBe(true);
    expect(value.sameName.matched, 'CONTROL: there are more').toBeGreaterThan(5);
    expect(value.sameName.links).toHaveLength(5);
  });

  it('★★★ a server still loading is asked twice, and its silence is never zero callers', async () => {
    const recovered = await ask({ symbol: 'split' }, serverSays([], LOADING), serverSays(REAL));
    expect(recovered.asked).toHaveLength(2);
    expect(recovered.value).toMatchObject({ matched: 2, checkedBy: { languageServer: true, problem: null } });
    const silent = await ask({ symbol: 'split' }, serverSays([], LOADING));
    expect(silent.value).toMatchObject({ matched: 0, checkedBy: { languageServer: false, problem: expect.stringContaining('still reading') } });
    const partial = await ask({ symbol: 'split' }, serverSays(REAL.slice(0, 2), LOADING));
    expect(partial.value).toMatchObject({ matched: 1, checkedBy: { languageServer: true, problem: expect.stringMatching(/still reading.*may be missing/u) } });
  });

  it('★★★ a file the server could not compile is named as the reason, although the server is ready', async () => {
    const failed = { ready: true, cause: 'translation_unit_did_not_compile', translationUnitFailed: true, missingHeaders: ['cstdint'] };
    const some = await ask({ symbol: 'split' }, serverSays(REAL, failed));
    expect(some.value).toMatchObject({ matched: 2, checkedBy: { languageServer: true, problem: expect.stringMatching(/could not compile the file.*cstdint.*may be missing/u) } });
    const none = await ask({ symbol: 'split' }, serverSays([], failed));
    expect(none.value).toMatchObject({ matched: 0, checkedBy: { languageServer: false, problem: expect.stringMatching(/could not compile.*found no use/u) } });
  });

  it('★★★ a server that never says it is done is not called busy: asking again would not help', async () => {
    const silent = { ready: false, cause: 'cold_index' };
    const named = await ask({ symbol: 'split' }, serverSays(REAL, silent, 'unknown'));
    expect(named.asked).toHaveLength(1);
    expect(named.value).toMatchObject({ matched: 2, checkedBy: { languageServer: true, problem: expect.stringMatching(/does not say.*may be missing/u) } });
    const nothing = await ask({ symbol: 'split' }, serverSays([], silent, 'unknown'));
    expect(nothing.value).toMatchObject({ matched: 0, checkedBy: { languageServer: false, problem: expect.stringMatching(/does not say.*found no use/u) } });
    for (const { value } of [named, nothing]) {
      expectAbsentWithLiveMatcher(/ask again/u, { forbidden: 'still reading the project; ask again', allowed: 'does not say whether it read' }, value.checkedBy.problem, 'advice that would not help');
    }
  });

  it('★★★ opens only files that import the target and hold a call the server did not name', async () => {
    const settled = await ask({ symbol: 'split' }, serverSays(REAL));
    expect(settled.asked.map(({ warmupFiles }) => warmupFiles), 'every such file was named, so it is asked once').toEqual([['src/router.js']]);
    const own = REAL.filter(({ file }) => file === 'src/real.js');
    const partial = await ask({ symbol: 'split' }, serverSays(own), serverSays(REAL));
    expect(partial.asked.map(({ warmupFiles }) => warmupFiles)).toEqual([['src/router.js'], ['src/router.js', 'src/both.js']]);
    expect(partial.value.matched).toBe(2);
  });

  it('★★★ a C++ question opens only its own file', async () => {
    const { value, asked } = await ask({ symbol: 'turn' }, serverSays([], { ready: false, cause: 'cold_index' }, 'unknown'));
    expect(value.sameName.links, 'CONTROL: the index has a call from a file that includes it').toMatchObject([{ path: 'src/use.cpp', line: 2, text: 'int go() { return turn(2); }', anchor: { name: 'go' } }]);
    expect(asked.length).toBeGreaterThan(0);
    for (const { warmupFiles } of asked) expect(warmupFiles).toEqual(['src/gear.h']);
  });

  it('a function with more uses than one answer looks at says so, though the server is ready', async () => {
    const many = (n) => Array.from({ length: n }, () => REAL[1]);
    const over = await ask({ symbol: 'split' }, serverSays(many(LIVE_BOUNDS.limit.max + 200)));
    expect(over.value.checkedBy).toEqual({ languageServer: true, problem: 'only the first 1000 of 1200 uses were looked at. Calls may be missing' });
    const exact = await ask({ symbol: 'split' }, serverSays(many(LIVE_BOUNDS.limit.max)));
    expect(exact.value.checkedBy.problem).toBeNull();
  });

  it('a ready server that finds no use is believed, and asked twice first', async () => {
    const { value, asked } = await ask({ symbol: 'words' }, serverSays([]));
    expect(asked).toHaveLength(2);
    expect(value).toMatchObject({ callers: [], matched: 0, checkedBy: { languageServer: true, problem: null } });
  });

  it('a declaration that moved in the working tree is not asked about at the wrong place', async () => {
    const path = join(repoRoot, 'src/router.js');
    writeFileSync(path, `\n\n\n\n${FILES['src/router.js']}`);
    try {
      const { value, asked } = await ask({ symbol: 'split' }, serverSays(REAL));
      expect(asked).toHaveLength(0);
      expect(value.checkedBy).toEqual({ languageServer: false, problem: expect.stringContaining('working tree') });
    } finally { writeFileSync(path, FILES['src/router.js']); }
  });

  it('a compiler link from an earlier collection is a caller without a server, and is not listed twice with one', async () => {
    const setProvenance = (provenance) => {
      const db = openExistingDb(join(repoRoot, '.aify-graph/graph.sqlite'), { readonly: false });
      try { db.run("UPDATE edges SET provenance = $provenance WHERE relation = 'CALLS' AND from_id IN (SELECT id FROM nodes WHERE label = 'match')", { provenance }); } finally { db.close(); }
    };
    setProvenance('LSP_VERIFIED');
    try {
      const without = await ask({ symbol: 'split' }, { status: 'error', errors: [{ code: 'language_server_missing', message: 'not installed' }] });
      expect(without.value.callers.map(({ from, line, text, calls }) => [from.name, line, text, calls])).toEqual([['match', 3, 'const a = split(p);', null]]);
      const withServer = await ask({ symbol: 'split' }, serverSays(REAL));
      expect(withServer.value.callers.map(({ from, line }) => [from.name, line])).toEqual([['match', 3], ['both', 4]]);
    } finally { setProvenance('EXTRACTED'); }
  });

  it('★★★ a verified link written in another file than the caller is not shown as a line of the caller', async () => {
    const setLeft = (provenance) => {
      const db = openExistingDb(join(repoRoot, '.aify-graph/graph.sqlite'), { readonly: false });
      try { db.run("UPDATE edges SET provenance = $provenance WHERE relation = 'PASSES_THROUGH' AND source_file = 'src/router.js'", { provenance }); } finally { db.close(); }
    };
    setLeft('LSP_VERIFIED');
    try {
      const { value } = await ask({ symbol: 'split' }, { status: 'error', errors: [{ code: 'language_server_missing', message: 'not installed' }] });
      expect(value.callers).toEqual([]);
      expect(value.sameName.links).toContainEqual(expect.objectContaining({ path: 'src/router.js', line: 2, text: 'return [path];' }));
    } finally { setLeft('INFERRED'); }
  });

  it('a call from a file outside the repository is withheld and counted', async () => {
    const { answer, value } = await ask({ symbol: 'split' }, serverSays(REAL));
    expect(value.withheld).toEqual({ outsideRepository: { targets: 0, callers: 2 } });
    expectAbsentWithLiveMatcher(/outside\.cpp/u, { forbidden: '../outside.cpp', allowed: 'src/real.js' }, JSON.stringify(answer), 'outside locations are withheld');
  });

  it('★★★ a C++ method asked by its name alone is one function, though its header declares it too', async () => {
    const { value } = await ask({ symbol: 'ignite', limit: 1 }, { status: 'error', error: 'no clangd' });
    expect(value.target).toMatchObject({ path: 'src/motor.cpp', lineRange: [2, 2] });
  });

  it.each([['Wheel', 1, 8], ['Pin', 3, 3], ['Gear', 4, 31], ['~Wheel', 5, 8]])(
    '★★★ the constructor or destructor %s is asked about at its own name, not at the class name before it', async (name, line, col) => {
      const { asked } = await ask({ anchor: { kind: 'symbol', path: 'src/wheel.cpp', name } }, serverSays([]));
      expect(asked[0]).toMatchObject({ file: 'src/wheel.cpp', line, col });
    });

  it('where nothing else has the name, the note says that and not what the lines are worth', async () => {
    const { value } = await ask({ symbol: 'ignite' }, serverSays([]));
    expect(value.sameName).toMatchObject({ matched: 0, note: 'No other call of this name was found.' });
  });

  it.each([['halt', 'overloads', 3], ['tune', 'methods of two classes', 2], ['gauge', 'a free function and one of the source file itself', 2],
    ['coast', 'a method and a function in another language', 3], ['pulse', 'a method and one of a class inside a function', 2],
    ['tick', 'methods of two unnamed namespaces', 2], ['bend', 'a declared method and one of a class inside a function', 2],
    ['lift', 'a method with a body in its class and another body', 2], ['slip', 'methods of two classes, one declared and one defined', 2]])(
    '★★★ %s: %s are still refused with every candidate', async (symbol, _, matched) => {
      const { value, asked } = await ask({ symbol });
      expect(asked, 'no server is asked').toEqual([]);
      expect(value).toMatchObject({ reasonCode: 'ambiguous_anchor', matched });
      expect(value.candidates).toHaveLength(matched);
      expect((await ask({ symbol, limit: 2 })).value, 'also when only two are shown').toMatchObject({ reasonCode: 'ambiguous_anchor', matched });
    });

  it('refuses an ambiguous name with candidates, takes a qualified anchor, and refuses a name it does not hold', async () => {
    const { value } = await ask({ symbol: 'run' }, serverSays([]));
    expect(value).toMatchObject({ reasonCode: 'ambiguous_anchor', matched: 2 });
    const cut = await ask({ symbol: 'run', limit: 1 }, serverSays([]));
    expect(cut.value).toMatchObject({ reasonCode: 'ambiguous_anchor', matched: 2, truncated: true });
    expect(cut.value.candidates).toHaveLength(1);
    expect((await ask({ anchor: value.candidates[0].anchor }, serverSays([]))).answer.ok).toBe(true);
    expect((await ask({ symbol: 'absent' }, serverSays([]))).value.reasonCode).toBe('not_in_index');
  });
});

// Last: the rebuild drops the links that were put into the index by hand above.
describe('an index of other text than the commit', () => {
  it('★★★ Godot: the function is the one in the commit, also when the index is of other text', async () => {
    const file = join(repoRoot, 'game/session.gd');
    try {
      writeFileSync(file, FILES['game/session.gd'].replace('func fly', `func other() -> void:\n${'\tpass\n'.repeat(9)}\nfunc fly`));
      await ensureFresh({ repoRoot, force: true });
      const { value } = await ask({ symbol: 'law_of', file: 'game/law.gd' });
      expect(value.sameName.links.map(({ line, anchor }) => [line, anchor?.name ?? null])).toEqual([[2, null], [5, 'fly']]);
    } finally {
      writeFileSync(file, FILES['game/session.gd']);
      await ensureFresh({ repoRoot, force: true });
    }
  });
});
