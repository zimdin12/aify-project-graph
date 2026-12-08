import { basename, dirname } from 'node:path';
import { treeSitterExtensions } from '../../language-registry.js';
import { moduleNameForPath, normalizeCallTarget } from '../extractors/generic.js';
import { nodeText } from '../walker.js';
import Rust from 'tree-sitter-rust';

// Rust, asserted construct by construct in tests/unit/ingest/language-matrix.test.js (fixture matrix-rust, #22).
//
// ⛔ AN `impl` BLOCK IS NOT A TYPE. It used to be a Class symbol named after the last plain type name in its header, so
// every `impl` minted another `Circle` node, and `impl<T: Shape> Shape for Wrapper<T>` minted a `Shape` that posed as the
// trait and owned an `area` of its own. Now a function inside an `impl` names its type as its parent (by qname, in this
// module), the generic walker emits CONTAINS from that type, and `impl Trait for Type` becomes IMPLEMENTS.

// Path keywords a qualified name can open with; they say where to look, not what the item is called.
const PATH_KEYWORDS = new Set(['crate', 'self', 'super']);

/** The declared name of a type expression: `Circle`, `Wrapper<T>` -> Wrapper, `a::B` -> B, `&T` -> T. */
function typeName(node, source) {
  if (!node) return '';
  switch (node.type) {
    case 'type_identifier': return nodeText(node, source).trim();
    case 'generic_type': return typeName(node.childForFieldName('type'), source);
    case 'scoped_type_identifier': return typeName(node.childForFieldName('name'), source);
    case 'reference_type': return typeName(node.childForFieldName('type'), source);
    default: return '';
  }
}

/** The segments of a path expression: `crate::shapes::Circle` -> ['crate', 'shapes', 'Circle']. */
function pathSegments(node, source) {
  if (!node) return [];
  if (node.type === 'scoped_identifier' || node.type === 'scoped_type_identifier') {
    return [...pathSegments(node.childForFieldName('path'), source), ...pathSegments(node.childForFieldName('name'), source)];
  }
  if (node.type === 'generic_type') return pathSegments(node.childForFieldName('type'), source);
  const text = nodeText(node, source).trim();
  return text ? [text] : [];
}

const withoutPathKeywords = (segments) => {
  let i = 0;
  while (i < segments.length && PATH_KEYWORDS.has(segments[i])) i += 1;
  return segments.slice(i);
};

/** The `impl` a function is declared directly in, or null. */
function enclosingImpl(node) {
  const list = node?.parent;
  return list?.type === 'declaration_list' && list.parent?.type === 'impl_item' ? list.parent : null;
}

/** The type an `impl` is for, unless it is one of the impl's own type parameters (`impl<T> Trait for T`). */
function implTypeName(impl, source) {
  const name = typeName(impl.childForFieldName('type'), source);
  if (!name) return '';
  const params = impl.childForFieldName('type_parameters');
  const own = (params?.namedChildren ?? []).map((p) => nodeText(p.childForFieldName('name'), source).trim());
  return own.includes(name) ? '' : name;
}

function rustFunctionSymbol({ node, source, moduleLabel }) {
  const name = nodeText(node.childForFieldName('name'), source).trim();
  if (!name) return null;
  // A body-less `fn` is a trait's required method. The same node in an `extern` block declares a foreign function,
  // which stays out, as it was before.
  if (node.type === 'function_signature_item' && node.parent?.parent?.type !== 'trait_item') return null;
  const impl = enclosingImpl(node);
  const owner = impl ? implTypeName(impl, source) : '';
  if (!owner) return { name };
  return { name, parentClass: owner, parentClassQname: `${moduleLabel}.${owner}` };
}

// ── `use` and `mod` ────────────────────────────────────────────────────────────────────────────────────────────────
//
// A `use` line imports the items it names: `use crate::shapes::{Circle, Shape};` is `shapes.Circle` and `shapes.Shape`.
// It used to emit every identifier in the path (`crate`, `shapes`, `Circle`, `Shape`), which the resolver could not bind.

/** [segments, alias] for each item a use tree imports. */
function useItems(node, source, prefix = []) {
  if (!node) return [];
  switch (node.type) {
    case 'scoped_identifier':
    case 'identifier':
    case 'crate':
    case 'self':
    case 'super': {
      const segments = [...prefix, ...pathSegments(node, source)];
      // `use a::{self}` imports `a` itself.
      return [[segments.at(-1) === 'self' ? segments.slice(0, -1) : segments, null]];
    }
    case 'use_as_clause':
      return [[[...prefix, ...pathSegments(node.childForFieldName('path'), source)],
        nodeText(node.childForFieldName('alias'), source).trim() || null]];
    case 'scoped_use_list': {
      const base = [...prefix, ...pathSegments(node.childForFieldName('path'), source)];
      return useItems(node.childForFieldName('list'), source, base);
    }
    case 'use_list':
      return node.namedChildren.flatMap((child) => useItems(child, source, prefix));
    case 'use_wildcard':
      return [[[...prefix, ...node.namedChildren.flatMap((child) => pathSegments(child, source))], null]];
    default:
      return [];
  }
}

function useTargets({ node, source }) {
  return useItems(node.childForFieldName('argument'), source)
    .map(([segments]) => withoutPathKeywords(segments).join('.'))
    .filter(Boolean);
}

// `mod shapes;` in src/lib.rs (or main.rs, mod.rs) is src/shapes.rs or src/shapes/mod.rs; in src/a.rs it is under src/a/.
// The target is that module's qname. Both layouts get the same one, because a mod.rs file is named for its directory
// (rustModuleLabel below).
function modTargets({ node, source, filePath }) {
  if (node.childForFieldName('body')) return [];
  const name = nodeText(node.childForFieldName('name'), source).trim();
  if (!name) return [];
  const path = filePath.replace(/\\/g, '/');
  const dir = ['lib.rs', 'main.rs', 'mod.rs'].includes(basename(path)) ? dirname(path) : path.replace(/\.rs$/u, '');
  return [moduleNameForPath(dir === '.' ? `${name}.rs` : `${dir}/${name}.rs`)];
}

// `src/render/mod.rs` is the module `render`, exactly as `src/render.rs` would be. Named by path alone it was
// `src.render.mod`, so `use crate::render::Canvas` could not reach it.
function rustModuleLabel({ filePath, defaultLabel }) {
  return basename(filePath.replace(/\\/g, '/')) === 'mod.rs' ? defaultLabel.replace(/\.mod$/u, '') : defaultLabel;
}

// ── calls ──────────────────────────────────────────────────────────────────────────────────────────────────────────
//
// `Circle::new(2.0)` keeps its type: target `Circle.new`, which the resolver binds by qname suffix to the one `new` that
// `Circle` owns. A bare `new` matched every type's constructor and bound to none. `R::new()` after `use … Renderer as
// R` becomes `Renderer.new`, and `Self::new()` inside an `impl` becomes `<Type>.new`.
//
// ⚠ ONLY THE TYPE IS KEPT, NOT THE MODULE PATH IN FRONT OF IT. `shapes::Circle::unit()` is `Circle.unit`, and a free
// function called through its module, `utils::helper()`, stays the bare `helper` it always was. A module path need not
// match where the item is declared (`pub use` re-exports it elsewhere), and a missed suffix would lose a call the bare
// name used to find. A method call through a value (`c.area()`) is unchanged: which impl answers it is the type checker's
// question.

// Keyed by the file's source text; correct because extractFile walks one file at a time, synchronously.
let aliasCache = { source: null, aliases: null };
function aliasesOf(root, source) {
  if (aliasCache.source === source) return aliasCache.aliases;
  const aliases = new Map();
  for (const child of root.namedChildren) {
    if (child.type !== 'use_declaration') continue;
    for (const [segments, alias] of useItems(child.childForFieldName('argument'), source)) {
      if (alias) aliases.set(alias, withoutPathKeywords(segments));
    }
  }
  aliasCache = { source, aliases };
  return aliases;
}

function rootOf(node) {
  let current = node;
  while (current?.parent) current = current.parent;
  return current;
}

function enclosingImplOfCall(node) {
  for (let current = node?.parent; current; current = current.parent) {
    if (current.type === 'impl_item') return current;
  }
  return null;
}

function rustCallTarget({ text, node, source }) {
  const callee = node.childForFieldName('function');
  if (callee?.type !== 'scoped_identifier') return normalizeCallTarget(text);
  let segments = pathSegments(callee, source);
  if (segments[0] === 'Self') {
    const impl = enclosingImplOfCall(node);
    const owner = impl ? implTypeName(impl, source) : '';
    if (!owner) return normalizeCallTarget(text);
    segments = [owner, ...segments.slice(1)];
  }
  const aliased = aliasesOf(rootOf(node), source).get(segments[0]);
  if (aliased?.length) segments = [...aliased, ...segments.slice(1)];
  // From the last type name before the item (a segment opening in upper case), or the item alone.
  let from = segments.length - 1;
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    if (/^[A-Z]/u.test(segments[i])) { from = i; break; }
  }
  return segments.slice(from).join('.') || normalizeCallTarget(text);
}

// ── IMPLEMENTS ─────────────────────────────────────────────────────────────────────────────────────────────────────
//
// `impl Trait for Type` (also `impl<T: …> Trait for Wrapper<T>`) is IMPLEMENTS from the type to the trait. The edge
// starts from the type's node, so it is emitted only when that type is declared in this file; the resolver does not
// accept an IMPLEMENTS whose source is a bare name.
function implementsRefs({ tree, source, filePath, symbolsById }) {
  const refs = [];
  const types = [...symbolsById.values()].filter((n) => n.type === 'Class');
  const visit = (node) => {
    if (node.type === 'impl_item') {
      const trait = typeName(node.childForFieldName('trait'), source);
      const owner = trait ? implTypeName(node, source) : '';
      const declared = owner ? types.filter((n) => n.label === owner) : [];
      if (declared.length === 1) {
        refs.push({
          from_id: declared[0].id,
          from_label: declared[0].label,
          relation: 'IMPLEMENTS',
          target: trait,
          source_file: filePath,
          source_line: node.startPosition.row + 1,
          confidence: 0.75,
          provenance: 'EXTRACTED',
          extractor: 'rust',
        });
      }
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(tree.rootNode);
  return { refs };
}

export default {
  language: 'rust',
  parser: Rust,
  extensions: treeSitterExtensions('rust'),
  confidence: {
    node: 0.75,
    import: 0.75,
    call: 0.75,
  },
  symbols: [
    {
      type: 'Function',
      nodeTypes: ['function_item', 'function_signature_item'],
      extractSymbolInfo: rustFunctionSymbol,
      signatureFields: ['parameters'],
    },
    { type: 'Class', nodeTypes: ['struct_item', 'enum_item', 'trait_item'], descendantTypes: ['type_identifier'] },
  ],
  refs: {
    imports: [
      { nodeTypes: ['use_declaration'], extractTargets: useTargets },
      { nodeTypes: ['mod_item'], extractTargets: modTargets },
    ],
    calls: [{ nodeTypes: ['call_expression'], field: 'function' }],
    references: [{ nodeTypes: ['identifier'] }],
  },
  normalizeCallTarget: rustCallTarget,
  moduleFromAst: rustModuleLabel,
  postExtract: implementsRefs,
};
