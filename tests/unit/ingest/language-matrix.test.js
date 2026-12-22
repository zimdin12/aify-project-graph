import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { openExistingDb } from '../../../mcp/stdio/storage/db.js';
import { extractFile } from '../../../mcp/stdio/ingest/extractors/generic.js';
import { getLanguageConfig } from '../../../mcp/stdio/ingest/languages/index.js';
import { readIndexedCallers } from '../../../scripts/lib/provider-lookups.mjs';
import { graphCallers } from '../../../mcp/stdio/query/verbs/callers.js';
import { graphImpact } from '../../../mcp/stdio/query/verbs/impact.js';
import { graphCensus } from '../../../mcp/stdio/query/verbs/census.js';

const FIXTURE_ROOT = join(process.cwd(), 'tests', 'fixtures', 'ingest');

const CASES = [
  {
    name: 'python',
    filePath: 'app.py',
    fixtureDir: 'tiny-python',
    expectedNodeType: 'Function',
    expectedConfidence: 0.95,
    expectedCallConfidence: 0.95,
    expectedImportTarget: 'os',
  },
  {
    name: 'typescript',
    filePath: 'app.ts',
    fixtureDir: 'tiny-typescript',
    expectedNodeType: 'Function',
    expectedConfidence: 0.9,
    expectedCallConfidence: 0.9,
    expectedImportTarget: null,
  },
  {
    name: 'php',
    filePath: 'app.php',
    fixtureDir: 'tiny-php',
    expectedNodeType: 'Function',
    expectedConfidence: 0.75,
    expectedCallConfidence: 0.75,
    expectedImportTarget: 'App\\Http\\Controllers\\HomeController',
  },
  {
    name: 'c',
    filePath: 'app.c',
    fixtureDir: 'tiny-c',
    expectedNodeType: 'Function',
    expectedConfidence: 0.75,
    expectedCallConfidence: 0.75,
    expectedImportTarget: 'stdio.h',
  },
];

describe('language config matrix', () => {
  for (const testCase of CASES) {
    it(`extracts ${testCase.name} fixtures with the expected tier confidence`, async () => {
      const config = getLanguageConfig(testCase.filePath);
      const source = await readFile(join(FIXTURE_ROOT, testCase.fixtureDir, testCase.filePath), 'utf8');

      const result = extractFile({
        filePath: `fixture/${testCase.filePath}`,
        source,
        config,
      });

      const symbolNode = result.nodes.find((node) =>
        node.type === testCase.expectedNodeType && node.label === 'run'
      );
      const callRef = result.refs.find((ref) =>
        ref.relation === 'CALLS' && ref.from_label === 'run'
      );

      expect(config.language).toBe(testCase.name);
      expect(symbolNode).toBeTruthy();
      expect(symbolNode.confidence).toBe(testCase.expectedConfidence);
      expect(callRef).toMatchObject({
        target: 'helper',
        confidence: testCase.expectedCallConfidence,
      });

      if (testCase.expectedImportTarget) {
        expect(result.refs).toEqual(expect.arrayContaining([
          expect.objectContaining({
            relation: 'IMPORTS',
            target: testCase.expectedImportTarget,
          }),
        ]));
      }
    });
  }
});

// ── PHP constructs, asserted on the FINAL graph edges (#15) ─────────────────────────────────────────────────────────
//
// The tier table in README used to say "Tier 2 (70-85%)" for PHP: a goal from the design spec, never a measurement.
// This block is what README now cites instead: each construct below is asserted on the edges the index writes for a
// small fixture repository (tests/fixtures/ingest/matrix-php), expected AND forbidden. It covers these constructs in
// this fixture, not a percentage of real-world PHP.
// Index a fixture repository the way a user would (a git checkout, `apg index`) and read back every edge with both
// ends' type, label and file. A construct claim is about these edges, not about what the extractor emitted.
const indexed = new Map();
function indexFixture(name) {
  const repo = join(mkdtempSync(join(tmpdir(), `apg-matrix-${name}-`)), 'repo');
  cpSync(join(process.cwd(), 'tests', 'fixtures', 'ingest', name), repo, { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'fixture');
  execFileSync(process.execPath, [join(process.cwd(), 'bin', 'apg.js'), 'index', repo], { stdio: 'ignore' });
  const db = openExistingDb(join(repo, '.aify-graph', 'graph.sqlite'));
  try {
    indexed.set(name, {
      repo,
      edges: db.all(`SELECT f.label AS from_label, f.type AS from_type, f.file_path AS from_file,
        e.relation, t.label AS to_label, t.type AS to_type, t.file_path AS to_file, json_extract(t.extra, '$.qname') AS to_qname,
        t.start_line AS to_line
        FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id`),
      nodes: db.all('SELECT type, label, file_path, start_line FROM nodes'),
    });
  } finally { db.close(); }
}
beforeAll(() => { indexFixture('matrix-php'); indexFixture('matrix-cpp'); indexFixture('matrix-rust'); indexFixture('matrix-cpp-decl'); }, 180_000);
afterAll(() => {
  for (const { repo } of indexed.values()) { try { rmSync(join(repo, '..'), { recursive: true, force: true }); } catch { /* win lock */ } }
});
const edgesOf = (name) => indexed.get(name).edges;
const edgeIn = (name) => (from, relation, to, toType) => edgesOf(name).filter((e) => e.from_label === from
  && e.relation === relation && e.to_label === to && (!toType || e.to_type === toType));
const edge = edgeIn('matrix-php');
let phpEdges;
beforeAll(() => { phpEdges = edgesOf('matrix-php'); });

describe('PHP constructs (final edges of tests/fixtures/ingest/matrix-php)', () => {
  it('★★★ expected: inheritance by a plain class name, and interface implementation', () => {
    expect(edge('CreditNote', 'EXTENDS', 'Document', 'Class').map((e) => e.to_file)).toEqual(['src/Billing/Document.php']);
    expect(edge('Invoice', 'IMPLEMENTS', 'Totals', 'Class')).toHaveLength(1);
  });

  it('★★★ expected: methods belong to their class, interface or trait', () => {
    for (const [owner, method] of [['Invoice', '__construct'], ['Invoice', 'total'], ['Invoice', 'fee'], ['Totals', 'total'], ['Stamps', 'stamp']]) {
      expect(edge(owner, 'CONTAINS', method, 'Method'), `${owner}::${method}`).toHaveLength(1);
    }
  });

  it('★★★ expected: static calls (`static::`, and through an aliased class) and an instance call on a typed property', () => {
    expect(edge('total', 'CALLS', 'fee', 'Method')).toHaveLength(1);
    expect(edge('fee', 'CALLS', 'zero', 'Method').map((e) => e.to_file)).toEqual(['src/Support/Money.php']);
    expect(edge('total', 'CALLS', 'cents', 'Method').map((e) => e.to_file)).toEqual(['src/Support/Money.php']);
    expect(edge('zero', 'REFERENCES', 'Money', 'Class')).toHaveLength(1);
  });

  it('★★★ forbidden: an untyped call that two methods could answer is not bound to either', () => {
    // `$invoice->total()`: both Totals::total and Invoice::total exist. Picking one would be a guess presented as an edge.
    expect(edge('issue', 'CALLS', 'total', 'Method')).toEqual([]);
    expect(edge('issue', 'CALLS', 'total')).toHaveLength(1); // control: the call is recorded, unresolved
  });

  it('★★★ forbidden (#5 negative control): a Route::get in a repository without Laravel makes no Route node', () => {
    // The file itself is typed Route by its path (routes/*.php), as the folder's child. What must not be there is a node
    // for the route it declares, which is what the framework plugin adds. The old check read edges only, and passed
    // because the folder's link to the file was being deleted.
    const file = 'routes/web.php';
    expect(indexed.get('matrix-php').nodes.filter((n) => n.type === 'Route').map((n) => [n.file_path, n.label])).toEqual([[file, 'web.php']]);
    expect(phpEdges.filter((e) => e.to_type === 'Route' || e.from_type === 'Route').map((e) => [e.from_type, e.relation, e.to_label]))
      .toEqual([['Directory', 'CONTAINS', 'web.php']]);
  });

  // KNOWN DEFECTS, pinned so they cannot pass silently. `it.fails` turns RED the day the defect is fixed, and the fix
  // must then move the assertion to the expected block above.
  it('★★★ forbidden: a parameter named `$cents` is not bound to the method Money::cents', () => {
    // php.js had no `references` rule, so the generic default took the `name` inside every `$variable` as a reference.
    expect(edge('__construct', 'REFERENCES', 'cents', 'Method')).toEqual([]);
    expect(edge('issue', 'REFERENCES', 'cents', 'Method')).toEqual([]);
    expect(edge('total', 'CALLS', 'cents', 'Method')).toHaveLength(1); // control: the real call to cents() still binds
  });

  it('★★★ forbidden: a property read `$this->amount->currency` is not bound to the method Money::currency()', () => {
    // On BookStack the same shape bound `$user->id` to ExternalBaseSessionGuard::id() and `$image->path` to
    // ThemeModule::path(): a property name matched to whichever class has a method of that name.
    expect(edge('label', 'REFERENCES', 'currency', 'Method')).toEqual([]);
    expect(edgesOf('matrix-php').filter((e) => e.to_label === 'currency' && e.to_type === 'Method' && e.from_label !== 'Money'))
      .toEqual([]);
  });

  // A qualified class name (which is what #4 rewrites an alias to) resolved to the FILE's Module node, not the class the
  // file declares: `extends BaseDocument` (an alias of App\Billing\Document) landed on the module, and "what extends
  // Document" missed Invoice.
  it('★★★ expected: an aliased (qualified) class name binds to the class its file declares', () => {
    expect(edge('Invoice', 'EXTENDS', 'Document', 'Class').map((e) => e.to_file)).toEqual(['src/Billing/Document.php']);
    expect(edge('Invoice', 'REFERENCES', 'Money', 'Class').map((e) => e.to_file)).toEqual(['src/Support/Money.php']);
    expect(phpEdges.filter((e) => ['EXTENDS', 'IMPLEMENTS', 'REFERENCES'].includes(e.relation) && e.to_type === 'Module'))
      .toEqual([]);
    // control: importing the name is still an import of the module
    expect(edge('Invoice.php', 'IMPORTS', 'App.Support.Money', 'Module')).toHaveLength(1);
  });
});

// ── C++ constructs, on the final edges of tests/fixtures/ingest/matrix-cpp (#15), tree-sitter only (no clangd) ──────
describe('C++ constructs (final edges of tests/fixtures/ingest/matrix-cpp)', () => {
  const cpp = edgeIn('matrix-cpp');
  const edgesFrom = (file, relation) => edgesOf('matrix-cpp').filter((e) => e.from_file === file && e.relation === relation);

  it('★★★ expected: out-of-class definitions belong to their class; inheritance; a virtual override', () => {
    expect(cpp('Shape', 'CONTAINS', 'sides', 'Method').map((e) => e.to_file).sort()).toEqual(['src/shape.cpp', 'src/shape.h']);
    expect(cpp('Shape', 'CONTAINS', 'unit', 'Method').map((e) => e.to_file)).toEqual(['src/shape.cpp']);
    expect(cpp('Square', 'EXTENDS', 'Shape', 'Class').map((e) => e.to_file)).toEqual(['src/shape.h']);
    const overrides = edgesFrom('src/shape.h', 'OVERRIDDEN_BY').filter((e) => e.from_label === 'area');
    expect(overrides.map((e) => e.to_file).sort()).toEqual(['src/shape.cpp', 'src/shape.h']);
  });

  it('★★★ expected: a qualified static call, a free function call, a template call, and an #include', () => {
    expect(cpp('main', 'CALLS', 'unit', 'Method').map((e) => e.to_file)).toEqual(['src/shape.cpp']);
    expect(cpp('main', 'CALLS', 'report', 'Function')).toHaveLength(1);
    expect(edgesFrom('src/shape.cpp', 'CALLS').filter((e) => e.to_label === 'twice' && e.to_type === 'Function')).toHaveLength(1);
    expect(cpp('main.cpp', 'IMPORTS', 'shape.h', 'File')).toHaveLength(1);
  });

  it('★★★ forbidden: a call through a base reference, which two methods could answer, binds to neither', () => {
    // `shape.area()` on a `const geo::Shape&`: Shape::area and Square::area both exist; only the type system can say.
    expect(cpp('report', 'CALLS', 'area', 'Method')).toEqual([]);
    expect(cpp('report', 'CALLS', 'area')).toHaveLength(1); // control: the call is recorded, unresolved
  });
});

// ── Rust constructs, on the final edges of tests/fixtures/ingest/matrix-rust (#22), tree-sitter only ────────────────
//
// README rated Rust "Tier 2 (70-85%)" and then "unmeasured". A probe for #22 found trait implementations missing, a
// trait's required method missing, every `impl` block minted as another node for its type, and `Type::new()` reduced
// to a bare `new` that nothing could resolve. These are the constructs README now names for Rust, in this fixture.
describe('Rust constructs (final edges of tests/fixtures/ingest/matrix-rust)', () => {
  const rs = edgeIn('matrix-rust');
  const typeNodes = (label) => indexed.get('matrix-rust').nodes.filter((n) => n.label === label && n.type === 'Class');
  const callTargets = (from, to) => rs(from, 'CALLS', to, 'Method').map((e) => e.to_qname).sort();

  it('★★★ expected: one node per type; an `impl` block adds its methods to that node instead of minting another', () => {
    for (const type of ['Shape', 'Circle', 'Wrapper', 'Renderer']) {
      expect(typeNodes(type).map((n) => n.file_path), type).toEqual(['src/shapes.rs']);
    }
    for (const [owner, method] of [['Circle', 'new'], ['Circle', 'unit'], ['Circle', 'area'], ['Wrapper', 'area'],
      ['Renderer', 'new'], ['Renderer', 'draw']]) {
      expect(rs(owner, 'CONTAINS', method, 'Method'), `${owner}::${method}`).toHaveLength(1);
    }
  });

  it('★★★ expected: a trait owns its required method and its default method', () => {
    // By line, because an `impl` block once posed as a second `Shape` and owned an `area` of its own (line 33).
    expect(rs('Shape', 'CONTAINS', 'area', 'Method').map((e) => e.to_line)).toEqual([2]);
    expect(rs('Shape', 'CONTAINS', 'describe', 'Method').map((e) => e.to_line)).toEqual([3]);
  });

  it('★★★ expected: `impl Trait for Type` is IMPLEMENTS, for a plain and a generic type', () => {
    expect(rs('Circle', 'IMPLEMENTS', 'Shape', 'Class')).toHaveLength(1);
    expect(rs('Wrapper', 'IMPLEMENTS', 'Shape', 'Class')).toHaveLength(1);
  });

  it('★★★ expected: a qualified call keeps its type: `Type::f`, through a `use … as` alias, `Self::f` and a module path', () => {
    expect(callTargets('draw_all', 'new')).toEqual(['src.shapes.Circle.new', 'src.shapes.Renderer.new']);
    expect(callTargets('unit', 'new')).toEqual(['src.shapes.Circle.new']);
    expect(callTargets('unit_area', 'unit')).toEqual(['src.shapes.Circle.unit']);
  });

  it('★★★ expected: `use` imports the items it names, and `mod name;` imports the module file', () => {
    for (const item of ['Circle', 'Shape', 'Renderer']) expect(rs('lib.rs', 'IMPORTS', item, 'Class'), item).toHaveLength(1);
    expect(rs('lib.rs', 'IMPORTS', 'src.shapes', 'Module').map((e) => e.to_file)).toEqual(['src/shapes.rs']);
  });

  it('★★★ expected: a module laid out as `name/mod.rs` is reached exactly like `name.rs`', () => {
    expect(rs('lib.rs', 'IMPORTS', 'src.render', 'Module').map((e) => e.to_file)).toEqual(['src/render/mod.rs']);
    expect(rs('lib.rs', 'IMPORTS', 'Canvas', 'Class').map((e) => e.to_file)).toEqual(['src/render/mod.rs']);
    expect(callTargets('paint', 'new')).toEqual(['src.render.Canvas.new', 'src.shapes.Renderer.new']);
  });

  it('★★★ expected (unchanged): a free function called through a module path still binds by its name', () => {
    // `util::total_of(...)`, where util.rs only re-exports it (`pub use crate::shapes::total_of`). The module path is
    // not where the function is declared, so only the TYPE in a path is kept and this stays the bare `total_of`.
    expect(rs('paint', 'CALLS', 'total_of', 'Function').map((e) => e.to_file)).toEqual(['src/shapes.rs']);
  });

  it('★★★ forbidden: a `use` line emits one import per item, not one per identifier in its path', async () => {
    const source = await readFile(join(FIXTURE_ROOT, 'matrix-rust', 'src', 'lib.rs'), 'utf8');
    const { refs } = extractFile({ filePath: 'src/lib.rs', source, config: getLanguageConfig('src/lib.rs') });
    expect(refs.filter((r) => r.relation === 'IMPORTS').map((r) => r.target).sort())
      .toEqual(['render.Canvas', 'shapes.Circle', 'shapes.Renderer', 'shapes.Shape', 'src.extra', 'src.render', 'src.shapes',
        'src.util']);
  });

  it('★★★ expected: an `impl` in another file still adds its methods to the type; only its IMPLEMENTS is not modelled', () => {
    // extra.rs holds `impl Renderer { fn clear }` and `impl Shape for Renderer`. The method's CONTAINS binds by the type's
    // NAME (the resolver's out-of-line owner lookup), so the file does not matter; its qname carries extra.rs's module.
    expect(rs('Renderer', 'CONTAINS', 'clear', 'Method').map((e) => e.to_file)).toEqual(['src/extra.rs']);
    expect(callTargets('paint', 'clear')).toEqual(['src.extra.Renderer.clear']);
    // README "not modelled": IMPLEMENTS starts from the type's node, which only the type's own file can name.
    expect(rs('Renderer', 'IMPLEMENTS', 'Shape')).toEqual([]);
  });

  it('★★★ not modelled, pinned: a blanket `impl<T: Shape> Describe for T` gives its method no owner named `T`', () => {
    // The impl's type is its own type parameter, so no type owns `label`: it stays a function of the file, not a
    // Method of a made-up `T` (which would also give it the qname `src.shapes.T.label`).
    const blanket = rs('shapes.rs', 'DEFINES', 'label').filter((e) => e.to_line === 59);
    expect(blanket.map((e) => e.to_type)).toEqual(['Function']);
    expect(edgesOf('matrix-rust').filter((e) => e.from_label === 'T' || e.to_label === 'T')).toEqual([]);
    expect(rs('Describe', 'CONTAINS', 'label', 'Method').map((e) => e.to_line)).toEqual([55]); // control: the trait's own
  });

  it('★★★ forbidden: a method call that three impls could answer binds to none of them', () => {
    // `c.area()` and `s.area()`: Shape::area, Circle::area and Wrapper::area all exist; only the type checker can say.
    expect(rs('draw_all', 'CALLS', 'area', 'Method')).toEqual([]);
    expect(rs('draw_all', 'CALLS', 'area')).toHaveLength(1); // control: the call is recorded, unresolved
  });
});

// ── C++ declarations and their out-of-class definitions (#25, #26), on tests/fixtures/ingest/matrix-cpp-decl ─────────
//
// #25: an in-class constructor or destructor DECLARATION (no return type, ending in `;`) made no node, so `find Window`
// missed `Window(SDL_Window*, WindowConfig) noexcept;`. #26: a method declared in its class and defined in the .cpp was
// two nodes, so a call `m_window->resize(3)` saw two candidates, bound to neither, and callers of `resize` answered 0.
// The two are one change: making the constructor declarations nodes would otherwise give them the same split.
// The call binds to the definition only (one call, one edge); a reader asking at the declaration widens to it.
describe('C++ declarations and out-of-class definitions (final edges of tests/fixtures/ingest/matrix-cpp-decl)', () => {
  const decl = edgeIn('matrix-cpp-decl');
  const methodLines = (label, file) => indexed.get('matrix-cpp-decl').nodes
    .filter((n) => n.type === 'Method' && n.label === label && n.file_path === file).map((n) => n.start_line).sort((a, b) => a - b);
  // [calling function, confirmed by a compiler] for each link the index holds, before provider-callers.mjs checks any.
  const indexedCallers = (path, name, repo = indexed.get('matrix-cpp-decl').repo) => {
    const answer = readIndexedCallers({ repoRoot: repo,
      request: { symbol: name, file: path, qualified: true, limit: 100 }, head: 'h'.repeat(40) });
    expect(answer.ok, JSON.stringify(answer)).toBe(true);
    const compiled = new Set(answer.value.callers.map(({ from }) => from.id));
    return answer.value.links.map((link) => [link.name, compiled.has(link.fromId)]).sort();
  };
  const callers = (path, name) => indexedCallers(path, name).map(([caller]) => caller);
  // Each caller's EDGE lines in a verb's text answer: one call site must be one row.
  const rowsPerCaller = (text, names) => Object.fromEntries(names.map((name) => [name,
    text.split('\n').filter((line) => line.startsWith(`EDGE ${name}→`)).length]));

  it('★★★ expected (#25): every in-class constructor and destructor declaration is a node', () => {
    // Lines 6 and 8 (`= default`, `= delete`) were already nodes; 7, 9, 10 and the destructor on 14 were not.
    expect(methodLines('Window', 'src/window.h')).toEqual([6, 7, 8, 9, 10]);
    expect(methodLines('~Window', 'src/window.h')).toEqual([14]);
    expect(methodLines('resize', 'src/window.h')).toEqual([11]); // control: a method declaration, as before
  });

  it('★★★ expected (#26): a call through `->` or `.` to a method declared in-class and defined out-of-class binds to its definition', () => {
    for (const caller of ['viaPointer', 'viaObject']) {
      expect(decl(caller, 'CALLS', 'resize', 'Method').map((e) => e.to_file), caller).toEqual(['src/window.cpp']);
    }
  });

  it('★★★ expected (#26): callers of that method answer from its declaration and from its definition', () => {
    expect(callers('src/window.h', 'resize')).toEqual(['viaObject', 'viaPointer']);
    expect(callers('src/window.cpp', 'resize')).toEqual(['viaObject', 'viaPointer']);
    // control: the widening stops at the identity; Window::dock's declaration does not pick up Panel::dock's callers
    expect(callers('src/window.h', 'inlineOnly')).toEqual(['viaInline']);
  });

  it('★★★ expected (#26): one call site is one caller in graph_callers, graph_impact and the census', async () => {
    const repo = indexed.get('matrix-cpp-decl').repo;
    // By bare name and by the qualified names the ambiguity refusal used to offer for the two nodes.
    for (const symbol of ['resize', 'Window::resize', 'Window.resize']) {
      expect(rowsPerCaller(await graphCallers({ repoRoot: repo, symbol }), ['viaPointer', 'viaObject']), symbol)
        .toEqual({ viaPointer: 1, viaObject: 1 });
    }
    expect(rowsPerCaller(await graphImpact({ repoRoot: repo, symbol: 'resize' }), ['viaPointer', 'viaObject']))
      .toEqual({ viaPointer: 1, viaObject: 1 });
    // Ten calling functions, one call each: viaPointer, viaObject, viaInline, viaConstParam, viaCommentedName, and the
    // unresolved twoClasses, viaOtherClass, noDefinition, tiltInt and tiltDouble.
    const census = await graphCensus({ repoRoot: repo });
    expect(census.edges_by_relation.find((r) => r.key === 'CALLS').count).toBe(10);
  });

  it('★★★ expected (#26): a caller with edges to both nodes is still one caller, keeping the verified edge', async () => {
    // clangd can resolve a call to the declaration while the name-based edge went to the definition. Copy the indexed
    // repo, add that verified edge, and ask both readers that widen to the identity.
    const repo = join(mkdtempSync(join(tmpdir(), 'apg-matrix-both-')), 'repo');
    cpSync(indexed.get('matrix-cpp-decl').repo, repo, { recursive: true });
    try {
      const db = openExistingDb(join(repo, '.aify-graph', 'graph.sqlite'), { readonly: false });
      try {
        const id = (label, file) => db.get('SELECT id FROM nodes WHERE label = $label AND file_path = $file', { label, file }).id;
        db.run(`INSERT INTO edges (from_id, to_id, relation, source_file, source_line, confidence, provenance, extractor)
          VALUES ($from, $to, 'CALLS', 'src/app.cpp', 7, 1.0, 'LSP_VERIFIED', 'cpp-clangd#test')`,
        { from: id('viaPointer', 'src/app.cpp'), to: id('resize', 'src/window.h') });
        // control: the graph now holds two CALLS edges from viaPointer into the identity
        expect(db.get(`SELECT count(*) AS n FROM edges e JOIN nodes t ON t.id = e.to_id
          WHERE e.from_id = $from AND e.relation = 'CALLS' AND t.label = 'resize'`, { from: id('viaPointer', 'src/app.cpp') }).n).toBe(2);
      } finally { db.close(); }
      const text = await graphCallers({ repoRoot: repo, symbol: 'resize' });
      expect(rowsPerCaller(text, ['viaPointer', 'viaObject'])).toEqual({ viaPointer: 1, viaObject: 1 });
      expect(text.split('\n').find((line) => line.startsWith('EDGE viaPointer→'))).toContain('lsp');
      expect(rowsPerCaller(await graphImpact({ repoRoot: repo, symbol: 'resize' }), ['viaPointer', 'viaObject']))
        .toEqual({ viaPointer: 1, viaObject: 1 });
      for (const anchor of ['src/window.h', 'src/window.cpp']) {
        expect(indexedCallers(anchor, 'resize', repo), anchor).toEqual([['viaObject', false], ['viaPointer', true]]);
      }
    } finally { try { rmSync(join(repo, '..'), { recursive: true, force: true }); } catch { /* win lock */ } }
  });

  it('★★★ expected (unchanged): a method defined in its class still binds; a class name still binds to the class', () => {
    expect(decl('viaInline', 'CALLS', 'inlineOnly', 'Method').map((e) => e.to_file)).toEqual(['src/window.h']);
    // Window now also names five constructor nodes; `class Panel : public Window` must still mean the class.
    expect(decl('Panel', 'EXTENDS', 'Window', 'Class').map((e) => e.to_file)).toEqual(['src/window.h']);
    expect(decl('Panel', 'EXTENDS', 'Window', 'Method')).toEqual([]);
  });

  it('★★★ forbidden: a call that two classes\' methods could answer binds to neither', () => {
    // `m_panel->dock()`: Window::dock and Panel::dock are each declared and defined. Only the type can say which.
    expect(decl('twoClasses', 'CALLS', 'dock', 'Method')).toEqual([]);
    expect(decl('twoClasses', 'CALLS', 'dock')).toHaveLength(1); // control: the call is recorded, unresolved
  });

  it('★★★ forbidden: a declaration in another class is not the same method', () => {
    // `m_logger->present()`: Logger::present is declared and defined outside the repository; Panel::present is declared
    // and defined here. One definition and two declarations, but Logger's declaration is not Panel's method.
    expect(decl('viaOtherClass', 'CALLS', 'present', 'Method')).toEqual([]);
    expect(decl('viaOtherClass', 'CALLS', 'present')).toHaveLength(1); // control: the call is recorded, unresolved
  });

  it('★★★ expected (#26): a definition that adds a by-value const or comments out a name is still the declared method', () => {
    // `void pan(double dx);` / `void Panel::pan(const double dx)`, and `setup(const WindowConfig& config);` /
    // `Panel::setup(const WindowConfig& /*config*/)`: neither difference is part of the function's type.
    expect(decl('viaConstParam', 'CALLS', 'pan', 'Method').map((e) => e.to_file)).toEqual(['src/window.cpp']);
    expect(decl('viaCommentedName', 'CALLS', 'setup', 'Method').map((e) => e.to_file)).toEqual(['src/window.cpp']);
  });

  it('★★★ forbidden: a call to an overloaded method binds to no overload, not to the only one defined here', () => {
    // Panel::tilt(int) is declared and defined; Panel::tilt(double) is declared and defined outside the repository.
    // `m_panel->tilt(2.5)` means the double overload, and only argument types could tell; neither call binds.
    expect(decl('tiltDouble', 'CALLS', 'tilt', 'Method')).toEqual([]);
    expect(decl('tiltInt', 'CALLS', 'tilt', 'Method')).toEqual([]);
    expect(decl('tiltDouble', 'CALLS', 'tilt')).toHaveLength(1); // control: the call is recorded, unresolved
  });

  it('★★★ forbidden: a method declared in two classes and defined in neither binds to neither', () => {
    // `m_logger->rotate()`: Panel::rotate and Logger::rotate are both declarations; no definition says which one.
    expect(decl('noDefinition', 'CALLS', 'rotate', 'Method')).toEqual([]);
    expect(decl('noDefinition', 'CALLS', 'rotate')).toHaveLength(1); // control: the call is recorded, unresolved
  });

  it('★★★ forbidden: widening an anchor to its identity never takes in the callers of another overload', () => {
    // Panel::scale(int) is defined in window.cpp and Panel::scale(double) in window_extra.cpp, each file holding one
    // `scale`, so each is a unique anchor. Give scale(int) a caller, then ask at scale(double).
    const repo = join(mkdtempSync(join(tmpdir(), 'apg-matrix-overload-')), 'repo');
    cpSync(indexed.get('matrix-cpp-decl').repo, repo, { recursive: true });
    try {
      const db = openExistingDb(join(repo, '.aify-graph', 'graph.sqlite'), { readonly: false });
      try {
        const id = (label, file) => db.get('SELECT id FROM nodes WHERE label = $label AND file_path = $file', { label, file }).id;
        db.run(`INSERT INTO edges (from_id, to_id, relation, source_file, source_line, confidence, provenance, extractor)
          VALUES ($from, $to, 'CALLS', 'src/app.cpp', 7, 1.0, 'LSP_VERIFIED', 'cpp-clangd#test')`,
        { from: id('viaPointer', 'src/app.cpp'), to: id('scale', 'src/window.cpp') });
      } finally { db.close(); }
      expect(indexedCallers('src/window_extra.cpp', 'scale', repo)).toEqual([]);
      // control: the same widening, asked at scale(int), finds it
      expect(indexedCallers('src/window.cpp', 'scale', repo).map(([caller]) => caller)).toEqual(['viaPointer']);
    } finally { try { rmSync(join(repo, '..'), { recursive: true, force: true }); } catch { /* win lock */ } }
  });
});
