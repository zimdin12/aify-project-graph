import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractFile } from '../../../mcp/stdio/ingest/extractors/generic.js';
import python from '../../../mcp/stdio/ingest/languages/python.js';
import php from '../../../mcp/stdio/ingest/languages/php.js';
import c from '../../../mcp/stdio/ingest/languages/c.js';
import cpp from '../../../mcp/stdio/ingest/languages/cpp.js';
import typescript from '../../../mcp/stdio/ingest/languages/typescript.js';
import javascript from '../../../mcp/stdio/ingest/languages/javascript.js';
import java from '../../../mcp/stdio/ingest/languages/java.js';
import ruby from '../../../mcp/stdio/ingest/languages/ruby.js';
import rust from '../../../mcp/stdio/ingest/languages/rust.js';

function findNode(nodes, type, label) {
  return nodes.find((node) => node.type === type && node.label === label);
}

function findRef(refs, relation, fromLabel, target) {
  return refs.find((ref) =>
    ref.relation === relation
    && ref.from_label === fromLabel
    && ref.target === target
  );
}

describe('generic extractor', () => {
  it('extracts Python symbols, containment edges, imports, and calls', () => {
    const source = [
      'import os',
      '',
      'class Greeter:',
      '    def hello(self, name):',
      '        print(name)',
      '',
      'def run():',
      '    hello("world")',
      '    return Greeter',
      '',
    ].join('\n');

    const result = extractFile({
      filePath: 'src/greeter.py',
      source,
      config: python,
    });

    expect(findNode(result.nodes, 'File', 'greeter.py')).toBeTruthy();
    expect(findNode(result.nodes, 'Module', 'src.greeter')).toBeTruthy();
    expect(findNode(result.nodes, 'Class', 'Greeter')).toBeTruthy();
    expect(findNode(result.nodes, 'Method', 'hello')).toBeTruthy();
    expect(findNode(result.nodes, 'Function', 'run')).toBeTruthy();

    expect(result.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ relation: 'CONTAINS', from_label: 'src.greeter', to_label: 'greeter.py' }),
        expect.objectContaining({ relation: 'DEFINES', from_label: 'greeter.py', to_label: 'Greeter' }),
        expect.objectContaining({ relation: 'DEFINES', from_label: 'greeter.py', to_label: 'run' }),
        expect.objectContaining({ relation: 'CONTAINS', from_label: 'Greeter', to_label: 'hello' }),
      ]),
    );

    expect(findRef(result.refs, 'IMPORTS', 'greeter.py', 'os')).toBeTruthy();
    expect(findRef(result.refs, 'CALLS', 'hello', 'print')).toBeTruthy();
    expect(findRef(result.refs, 'CALLS', 'run', 'hello')).toBeTruthy();
    expect(findRef(result.refs, 'REFERENCES', 'run', 'Greeter')).toBeTruthy();
  });

  it('extracts PHP classes, methods, imports, and function calls', () => {
    const source = [
      '<?php',
      'use App\\Http\\Controllers\\HomeController;',
      '',
      'function run() {',
      '  helper();',
      '}',
      '',
      'class Greeter {',
      '  public function hello($name) {',
      '    helper();',
      '  }',
      '}',
      '',
    ].join('\n');

    const result = extractFile({
      filePath: 'app/Greeter.php',
      source,
      config: php,
    });

    expect(findNode(result.nodes, 'File', 'Greeter.php')).toBeTruthy();
    expect(findNode(result.nodes, 'Module', 'app.Greeter')).toBeTruthy();
    expect(findNode(result.nodes, 'Function', 'run')).toBeTruthy();
    expect(findNode(result.nodes, 'Class', 'Greeter')).toBeTruthy();
    expect(findNode(result.nodes, 'Method', 'hello')).toBeTruthy();

    expect(findRef(result.refs, 'IMPORTS', 'Greeter.php', 'App\\Http\\Controllers\\HomeController')).toBeTruthy();
    expect(findRef(result.refs, 'CALLS', 'run', 'helper')).toBeTruthy();
    expect(findRef(result.refs, 'CALLS', 'hello', 'helper')).toBeTruthy();
  });

  it('extracts C functions and include dependencies with tier confidence', () => {
    const source = [
      '#include <stdio.h>',
      '',
      'int helper(void);',
      'int run(void) {',
      '  helper();',
      '  return 0;',
      '}',
      '',
    ].join('\n');

    const result = extractFile({
      filePath: 'src/run.c',
      source,
      config: c,
    });

    const fileNode = findNode(result.nodes, 'File', 'run.c');
    const functionNode = findNode(result.nodes, 'Function', 'run');
    expect(fileNode).toBeTruthy();
    expect(functionNode).toBeTruthy();
    expect(functionNode.confidence).toBe(0.75);

    expect(findRef(result.refs, 'IMPORTS', 'run.c', 'stdio.h')).toBeTruthy();
    expect(findRef(result.refs, 'CALLS', 'run', 'helper')).toMatchObject({
      confidence: 0.75,
      extractor: 'c',
    });
  });

  it('emits REFERENCES for non-call symbol usage inside call arguments', () => {
    const source = [
      'def get_db():',
      '    pass',
      '',
      'def route(Depends):',
      '    return Depends(get_db)',
      '',
    ].join('\n');

    const result = extractFile({
      filePath: 'service/routes.py',
      source,
      config: python,
    });

    expect(findRef(result.refs, 'CALLS', 'route', 'Depends')).toBeTruthy();
    expect(findRef(result.refs, 'REFERENCES', 'route', 'get_db')).toBeTruthy();
  });

  it('emits inheritance refs for class extension and interface implementation', () => {
    const pythonSource = [
      'class Base:',
      '    pass',
      '',
      'class Child(Base):',
      '    pass',
      '',
    ].join('\n');

    const pythonResult = extractFile({
      filePath: 'service/models.py',
      source: pythonSource,
      config: python,
    });

    expect(findRef(pythonResult.refs, 'EXTENDS', 'Child', 'Base')).toBeTruthy();

    const tsSource = [
      'interface Runner {}',
      'class Base {}',
      'class Child extends Base implements Runner {}',
      '',
    ].join('\n');

    const tsResult = extractFile({
      filePath: 'src/models.ts',
      source: tsSource,
      config: typescript,
    });

    expect(findRef(tsResult.refs, 'EXTENDS', 'Child', 'Base')).toBeTruthy();
    expect(findRef(tsResult.refs, 'IMPLEMENTS', 'Child', 'Runner')).toBeTruthy();
  });

  it('extracts arrow / function-expression consts as Function symbols (audit W3 #4)', () => {
    const tsSource = [
      'export const fetchUser = async (id: string) => { return id; };',
      'const renderWidget = function () { return 1; };',
      'const MAX = 5;',                 // data const → NOT a symbol
      'const cfg = makeConfig();',      // call-valued const → NOT a symbol
      'const { a, b } = destructured;', // destructuring → NOT a symbol
      '',
    ].join('\n');
    const result = extractFile({ filePath: 'src/widgets.ts', source: tsSource, config: typescript });

    expect(findNode(result.nodes, 'Function', 'fetchUser')).toBeTruthy();
    expect(findNode(result.nodes, 'Function', 'renderWidget')).toBeTruthy();
    expect(findNode(result.nodes, 'Function', 'MAX')).toBeFalsy();
    expect(findNode(result.nodes, 'Function', 'cfg')).toBeFalsy();
    expect(findNode(result.nodes, 'Function', 'a')).toBeFalsy();

    // Same for plain JS.
    const jsResult = extractFile({ filePath: 'src/util.js', source: 'export const handler = () => {};\nconst n = 3;\n', config: javascript });
    expect(findNode(jsResult.nodes, 'Function', 'handler')).toBeTruthy();
    expect(findNode(jsResult.nodes, 'Function', 'n')).toBeFalsy();
  });

  it('does NOT extract a C++ forward declaration as a Class node (audit: owner ambiguity)', () => {
    const fwd = extractFile({ filePath: 'engine/Engine.h', source: 'class DayNightCycle;\n', config: cpp });
    expect(findNode(fwd.nodes, 'Class', 'DayNightCycle')).toBeFalsy();
    // ...but a real definition with a body still produces a Class node.
    const def = extractFile({ filePath: 'engine/DayNightCycle.h', source: 'class DayNightCycle {\npublic:\n  void update();\n};\n', config: cpp });
    expect(findNode(def.nodes, 'Class', 'DayNightCycle')).toBeTruthy();
  });

  it('marks a file default export with extra.isDefaultExport (audit W3)', () => {
    const tsSource = 'export default class Service {}\n';
    const result = extractFile({ filePath: 'src/service.ts', source: tsSource, config: typescript });
    const svc = findNode(result.nodes, 'Class', 'Service');
    expect(svc).toBeTruthy();
    expect(svc.extra.isDefaultExport).toBe(true);
  });

  it('captures `new Foo()` as a CALLS edge to the constructor (audit W3, class instantiation)', () => {
    const tsSource = [
      'class Widget {}',
      'function build() { return new Widget(); }',
      '',
    ].join('\n');
    const result = extractFile({ filePath: 'src/build.ts', source: tsSource, config: typescript });
    expect(findNode(result.nodes, 'Class', 'Widget')).toBeTruthy();
    expect(findRef(result.refs, 'CALLS', 'build', 'Widget')).toBeTruthy();
  });

  it('extracts class arrow-FIELDS as methods, classifying by value (React handler idiom)', () => {
    const tsSource = [
      'class Widget {',
      '  handleSubmit = () => { return 1; };',  // arrow field → Method
      '  onClick = function () { return 2; };',  // fn-expr field → Method
      '  count = 0;',                            // data field → NOT a symbol
      '  items: string[] = [];',                 // data field → NOT a symbol
      '}',
      '',
    ].join('\n');
    const result = extractFile({ filePath: 'src/widget.ts', source: tsSource, config: typescript });
    expect(findNode(result.nodes, 'Method', 'handleSubmit')).toBeTruthy();
    expect(findNode(result.nodes, 'Method', 'onClick')).toBeTruthy();
    expect(result.nodes.find((n) => n.label === 'count')).toBeFalsy();
    expect(result.nodes.find((n) => n.label === 'items')).toBeFalsy();
  });

  it('extracts TS enum + abstract class as symbols (audit W3 #4)', () => {
    const tsSource = [
      'export enum Color { Red, Green }',
      'export abstract class Shape { abstract area(): number; }',
      '',
    ].join('\n');
    const result = extractFile({ filePath: 'src/types.ts', source: tsSource, config: typescript });
    expect(findNode(result.nodes, 'Type', 'Color')).toBeTruthy();
    expect(findNode(result.nodes, 'Class', 'Shape')).toBeTruthy();
  });

  it('types test functions as Test and emits TESTS refs for their calls', () => {
    const source = [
      'def helper():',
      '    pass',
      '',
      'def test_helper():',
      '    helper()',
      '',
    ].join('\n');

    const result = extractFile({
      filePath: 'tests/test_helper.py',
      source,
      config: python,
    });

    expect(findNode(result.nodes, 'Test', 'test_helper')).toBeTruthy();
    expect(findRef(result.refs, 'CALLS', 'test_helper', 'helper')).toBeTruthy();
    expect(findRef(result.refs, 'TESTS', 'test_helper', 'helper')).toBeTruthy();
  });

  it('emits multiple import refs for Python from-import statements', () => {
    const source = [
      'from service.db import get_db, close_db',
      '',
    ].join('\n');

    const result = extractFile({
      filePath: 'service/routes.py',
      source,
      config: python,
    });

    expect(findRef(result.refs, 'IMPORTS', 'routes.py', 'service.db.get_db')).toBeTruthy();
    expect(findRef(result.refs, 'IMPORTS', 'routes.py', 'service.db.close_db')).toBeTruthy();
  });

  it('emits named TypeScript imports with module-qualified targets', () => {
    const source = [
      "import { foo, bar as baz } from './helpers';",
      '',
    ].join('\n');

    const result = extractFile({
      filePath: 'src/main.ts',
      source,
      config: typescript,
    });

    expect(findRef(result.refs, 'IMPORTS', 'main.ts', 'src/helpers.foo')).toBeTruthy();
    expect(findRef(result.refs, 'IMPORTS', 'main.ts', 'src/helpers.bar')).toBeTruthy();
  });

  it('emits USES_TYPE refs for signature annotations without downgrading them to REFERENCES', () => {
    const pythonSource = [
      'class Greeter:',
      '    pass',
      '',
      'def run(item: Greeter) -> Greeter:',
      '    return item',
      '',
    ].join('\n');

    const pythonResult = extractFile({
      filePath: 'service/types.py',
      source: pythonSource,
      config: python,
    });

    const pythonTypeRefs = pythonResult.refs.filter((ref) =>
      ref.from_label === 'run' && ref.relation === 'USES_TYPE' && ref.target === 'Greeter'
    );
    expect(pythonTypeRefs).toHaveLength(2);
    expect(findRef(pythonResult.refs, 'REFERENCES', 'run', 'Greeter')).toBeFalsy();

    const tsSource = [
      'interface Runner {}',
      'class Greeter {}',
      'function run(item: Greeter): Runner {',
      '  return item as unknown as Runner;',
      '}',
      '',
    ].join('\n');

    const tsResult = extractFile({
      filePath: 'src/types.ts',
      source: tsSource,
      config: typescript,
    });

    expect(findRef(tsResult.refs, 'USES_TYPE', 'run', 'Greeter')).toBeTruthy();
    expect(findRef(tsResult.refs, 'USES_TYPE', 'run', 'Runner')).toBeTruthy();
  });

  it('emits Java import refs from import_declaration descendants', () => {
    const source = [
      'import java.util.List;',
      'import com.example.Service;',
      '',
      'class Greeter {}',
      '',
    ].join('\n');

    const result = extractFile({
      filePath: 'src/Greeter.java',
      source,
      config: java,
    });

    expect(findRef(result.refs, 'IMPORTS', 'Greeter.java', 'java.util.List')).toBeTruthy();
    expect(findRef(result.refs, 'IMPORTS', 'Greeter.java', 'com.example.Service')).toBeTruthy();
  });

  it('limits Ruby imports to require statements', () => {
    const source = [
      'require "json"',
      'require_relative "lib/worker"',
      'foo(bar)',
      '',
    ].join('\n');

    const result = extractFile({
      filePath: 'app/main.rb',
      source,
      config: ruby,
    });

    expect(findRef(result.refs, 'IMPORTS', 'main.rb', 'json')).toBeTruthy();
    expect(findRef(result.refs, 'IMPORTS', 'main.rb', 'lib/worker')).toBeTruthy();
    expect(findRef(result.refs, 'IMPORTS', 'main.rb', 'foo')).toBeFalsy();
    // `foo(bar)` is a real call at file scope; it is owned by the File node, not dropped.
    expect(findRef(result.refs, 'CALLS', 'main.rb', 'foo')).toBeTruthy();
  });

  it('a Rust impl block adds its methods to the type, without a second type node (#22)', () => {
    const source = [
      'struct Greeter;',
      'impl Greeter {',
      '  fn run() {}',
      '}',
      '',
    ].join('\n');

    const result = extractFile({
      filePath: 'src/greeter.rs',
      source,
      config: rust,
    });

    // The impl block used to be a second Class named Greeter that owned `run`. Now the struct is the only Greeter,
    // and `run` names it as its parent; the resolver binds the CONTAINS (asserted on final edges in language-matrix).
    expect(result.nodes.filter((n) => n.type === 'Class' && n.label === 'Greeter')).toHaveLength(1);
    const run = findNode(result.nodes, 'Method', 'run');
    expect(run?.extra).toMatchObject({ parent_class: 'Greeter', qname: 'src.greeter.Greeter.run' });
    expect(result.refs).toEqual(expect.arrayContaining([
      expect.objectContaining({ relation: 'CONTAINS', from_target: 'Greeter', to_id: run.id }),
    ]));
  });

  it('extracts out-of-class C++ method definitions as Method with parent class metadata', () => {
    const fixtureDir = join(process.cwd(), 'tests', 'fixtures', 'ingest', 'tiny-cpp-methods');
    const source = readFileSync(join(fixtureDir, 'Foo.cpp'), 'utf8');

    const result = extractFile({
      filePath: 'src/Foo.cpp',
      source,
      config: cpp,
    });

    const method = findNode(result.nodes, 'Method', 'bar');
    expect(method).toBeTruthy();
    expect(method.extra.parent_class).toBe('Foo');
    expect(method.extra.qname).toBe('Foo.bar');
    expect(result.refs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ relation: 'CONTAINS', from_target: 'Foo', to_id: method.id }),
      ]),
    );
  });

  it('emits REFERENCES for TypeScript and JavaScript decorators', () => {
    const fixtureDir = join(process.cwd(), 'tests', 'fixtures', 'ingest', 'tiny-typescript');
    const tsSource = readFileSync(join(fixtureDir, 'decorators.ts'), 'utf8');
    const jsSource = readFileSync(join(fixtureDir, 'decorators.js'), 'utf8');

    const tsResult = extractFile({
      filePath: 'src/decorators.ts',
      source: tsSource,
      config: typescript,
    });
    const jsResult = extractFile({
      filePath: 'src/decorators.js',
      source: jsSource,
      config: javascript,
    });

    expect(findRef(tsResult.refs, 'REFERENCES', 'AppController', 'Controller')).toBeTruthy();
    expect(findRef(tsResult.refs, 'REFERENCES', 'list', 'Get')).toBeTruthy();
    expect(findRef(tsResult.refs, 'REFERENCES', 'TodoStore', 'observable')).toBeTruthy();

    expect(findRef(jsResult.refs, 'REFERENCES', 'Widget', 'Component')).toBeTruthy();
    expect(findRef(jsResult.refs, 'REFERENCES', 'boot', 'action')).toBeTruthy();
  });

  it('extracts template-specialized C++ methods as Method with stripped template scope', () => {
    const fixtureDir = join(process.cwd(), 'tests', 'fixtures', 'ingest', 'tiny-cpp-methods');
    const source = readFileSync(join(fixtureDir, 'FooTemplate.cpp'), 'utf8');

    const result = extractFile({
      filePath: 'src/FooTemplate.cpp',
      source,
      config: cpp,
    });

    const method = findNode(result.nodes, 'Method', 'bar');
    expect(method).toBeTruthy();
    expect(method.extra.parent_class).toBe('Foo');
    expect(method.extra.qname).toBe('Foo.bar');
    expect(result.refs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ relation: 'CONTAINS', from_target: 'Foo', to_id: method.id }),
      ]),
    );
  });

  it('keeps C++ class context for explicit self and qualified method calls', () => {
    const source = `
class ChunkManager {
public:
  void tick();
  void isOpenAir();
};

void ChunkManager::tick() {
  isOpenAir();
  this->isOpenAir();
  ChunkManager::isOpenAir();
  World::ChunkManager<int>::isOpenAir();
  other.isOpenAir();
}
`;

    const result = extractFile({
      filePath: 'engine/voxel/ChunkManager.cpp',
      source,
      config: cpp,
    });

    const targets = result.refs
      .filter((ref) => ref.relation === 'CALLS' && ref.from_label === 'tick')
      .map((ref) => ref.target);

    expect(targets).toContain('ChunkManager.isOpenAir');
    expect(targets.filter((target) => target === 'ChunkManager.isOpenAir')).toHaveLength(2);
    expect(targets).toContain('World.ChunkManager.isOpenAir');
    expect(targets.filter((target) => target === 'isOpenAir')).toHaveLength(2);
    expect(targets).toContain('isOpenAir');
  });

  it('resolves templated C++ calls to their base symbol (finding #3 — caller coverage)', () => {
    // Template args on the leaf/bare name previously left the target verbatim
    // (`make<int>`, `Pool::acquire<Foo>`, `World::Mgr<int>::tick`) so the CALLS
    // edge never resolved to the base node. Strip them.
    const source = `
template<typename T> T make();
void spawn() {
  make<int>();
  Pool::acquire<Foo>();
  World::Mgr<int>::tick();
  registry.emplace<Velocity>();
  std::vector<int> v;
}
`;
    const result = extractFile({ filePath: 'engine/Spawn.cpp', source, config: cpp });
    const targets = result.refs
      .filter((ref) => ref.relation === 'CALLS' && ref.from_label === 'spawn')
      .map((ref) => ref.target);

    expect(targets).toContain('make');                 // bare templated fn
    expect(targets).toContain('Pool.acquire');         // qualified + leaf template
    expect(targets).toContain('World.Mgr.tick');       // scope + leaf templates
    expect(targets).toContain('emplace');              // obj.method<T>() stays bare leaf
    // No verbatim `<...>` leaked into any resolved target.
    expect(targets.some((t) => t.includes('<') || t.includes('>'))).toBe(false);
  });

  it('strips template args from a name CONTAINING "operator" but preserves real operator overloads', () => {
    // Regression: the old `s.includes('operator')` guard left `operatorCount<int>`
    // verbatim, re-dropping the caller edge. A name that merely contains the
    // substring must still be stripped; a true operator<…> spelling must not.
    const source = `
void use() {
  operatorCount<int>();
  Registry::operatorPick<Foo>();
}
`;
    const result = extractFile({ filePath: 'engine/Op2.cpp', source, config: cpp });
    const targets = result.refs
      .filter((ref) => ref.relation === 'CALLS' && ref.from_label === 'use')
      .map((ref) => ref.target);
    expect(targets).toContain('operatorCount');        // substring, not an overload → stripped
    expect(targets).toContain('Registry.operatorPick');
    expect(targets.some((t) => /[<>]/.test(t))).toBe(false);
  });

  it('resolves leading-:: global-scope calls and ->template disambiguator calls', () => {
    const source = `
void use() {
  ::globalFoo();
  p->template get<T>();
}
`;
    const result = extractFile({ filePath: 'engine/Op3.cpp', source, config: cpp });
    const targets = result.refs
      .filter((ref) => ref.relation === 'CALLS' && ref.from_label === 'use')
      .map((ref) => ref.target);
    expect(targets).toContain('globalFoo');   // leading :: stripped
    expect(targets).toContain('get');         // `template` keyword dropped, leaf kept
    expect(targets.some((t) => t.includes('template') || t.startsWith('::'))).toBe(false);
  });

  it('attributes C++ file-scope / static-initializer calls to the File node (self-registration idiom)', () => {
    const source = `
static bool _reg = Factory::registerType();
int g_count = computeCount();
`;
    const result = extractFile({ filePath: 'engine/Reg.cpp', source, config: cpp });
    const calls = result.refs.filter((ref) => ref.relation === 'CALLS');
    const targets = calls.map((ref) => ref.target);
    expect(targets).toContain('Factory.registerType'); // previously dropped (no owner)
    expect(targets).toContain('computeCount');
    // attributed to the File node, not silently dropped
    expect(calls.every((ref) => ref.from_label === 'Reg.cpp')).toBe(true);
  });

  // ⛔ THE WRONG ZERO THIS PINS: `main` in bin/apg.js had 0 callers in the graph while the same file ends
  // with `main().then(...)`. A call with no enclosing function was dropped for every language except C/C++,
  // so graph_callers answered "nobody calls this" about a live entry point.
  it('attributes a JS module-level call to the File node', () => {
    const source = 'async function main() { return 0; }\n\nmain().then((code) => process.exit(code));\n';
    const calls = extractFile({ filePath: 'bin/tool.js', source, config: javascript }).refs
      .filter((ref) => ref.relation === 'CALLS' && ref.target === 'main');
    expect(calls).toHaveLength(1);
    expect(calls[0].from_label).toBe('tool.js');
  });

  it('attributes a call inside a module-level callback to the File node', () => {
    const source = "import { helper } from './h.js';\n\ndescribe('x', () => {\n  helper();\n});\n";
    const calls = extractFile({ filePath: 'tests/x.test.js', source, config: javascript }).refs
      .filter((ref) => ref.relation === 'CALLS' && ref.target === 'helper');
    expect(calls.map((ref) => ref.from_label)).toEqual(['x.test.js']);
  });

  it('attributes a Python `if __name__ == "__main__"` call to the File node', () => {
    const source = 'def main():\n    return 0\n\n\nif __name__ == "__main__":\n    main()\n';
    const calls = extractFile({ filePath: 'tools/run.py', source, config: python }).refs
      .filter((ref) => ref.relation === 'CALLS' && ref.target === 'main');
    expect(calls.map((ref) => ref.from_label)).toEqual(['run.py']);
  });

  it('a call INSIDE a function is still owned by the function, not the file', () => {
    const source = 'function helper() {}\nfunction outer() {\n  helper();\n}\n';
    const calls = extractFile({ filePath: 'src/a.js', source, config: javascript }).refs
      .filter((ref) => ref.relation === 'CALLS' && ref.target === 'helper');
    expect(calls.map((ref) => ref.from_label)).toEqual(['outer']);
  });

  it('template-arg stripping is safe: no bracket leakage on multi-arg / nested templates', () => {
    const source = `
void use() {
  build<Map<int, Foo>>();
  emit<A, B>();
}
`;
    const result = extractFile({ filePath: 'engine/Op.cpp', source, config: cpp });
    const targets = result.refs
      .filter((ref) => ref.relation === 'CALLS' && ref.from_label === 'use')
      .map((ref) => ref.target);
    // nested + multi-arg template lists collapse to the base name, no `<`/`>`/`,`
    expect(targets).toContain('build');
    expect(targets).toContain('emit');
    expect(targets.some((t) => /[<>,]/.test(t))).toBe(false);
  });

  it('extracts Eloquent relationships and dispatch calls (PHP postExtract)', () => {
    const source = [
      '<?php',
      'namespace App\\Models;',
      '',
      'use Illuminate\\Database\\Eloquent\\Model;',
      'use App\\Jobs\\SendWelcomeEmail;',
      '',
      'class User extends Model {',
      '  public function tokens() {',
      '    return $this->hasMany(Token::class);',
      '  }',
      '  public function profile() {',
      '    return $this->hasOne(Profile::class);',
      '  }',
      '  public function welcome() {',
      '    Bus::dispatch(SendWelcomeEmail::class);',
      '  }',
      '}',
      '',
    ].join('\n');

    const result = extractFile({
      filePath: 'app/Models/User.php',
      source,
      config: php,
    });

    const usesType = result.refs.filter((r) => r.relation === 'USES_TYPE' && r.from_label === 'User');
    const targets = usesType.map((r) => r.target);
    expect(targets).toContain('Token');
    expect(targets).toContain('Profile');

    const dispatch = result.refs.find((r) => r.relation === 'REFERENCES' && r.target === 'SendWelcomeEmail');
    expect(dispatch).toBeTruthy();
  });
});
