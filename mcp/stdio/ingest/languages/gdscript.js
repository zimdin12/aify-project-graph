import { treeSitterExtensions } from '../../language-registry.js';
import GDScript from 'tree-sitter-gdscript';

// GDScript: declarations only. A script's functions, its inner classes with their methods, its class_name, and its
// enums, signals and constants.
//
// No calls and no imports. A call names a method on an object whose type only the engine or a language server knows,
// and matching it by name alone would tie it to every script with a function of that name. Which files use a script is
// answered from the text instead (query/file-uses.js).

/** The script itself, or the body of an inner class: what a member is declared in. Inside a function it is local. */
const isMember = (node) => ['source', 'class_body'].includes(node.parent?.type);

// A call as a line of text shows it, for the list of possible callers. In a scene, a signal's connection calls its method.
function isCall(line, name, path) {
  if (path.endsWith('.tscn')) return line.startsWith('[connection ') && line.includes(` method="${name}"`);
  const code = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gu, '""').replace(/#.*$/u, '').replace(/\bfunc\s+\w+\s*\(/u, '');
  return new RegExp(`(?<![\\w$])${name}\\s*\\(`, 'u').test(code);
}

export default {
  language: 'gdscript',
  parser: GDScript,
  extensions: treeSitterExtensions('gdscript'),
  // Calls are not read, so a whole-file watch must look at the text (scripts/lib/anchor-resolver.mjs).
  watchedAsText: true,
  callsInText: { globs: ['*.gd', '*.tscn'], isCall },
  testDetector: ({ label, resolvedType }) => ['Function', 'Method'].includes(resolvedType) && label.startsWith('test_'),
  confidence: { node: 0.9 },
  symbols: [
    { type: 'Class', nodeTypes: ['class_definition', 'class_name_statement'], field: 'name' },
    { type: 'Function', nodeTypes: ['function_definition'], field: 'name', signatureFields: ['parameters'] },
    // The grammar gives a script's own `func _init` a node of its own, without a name field.
    { type: 'Function', nodeTypes: ['constructor_definition'], extractSymbolInfo: () => ({ name: '_init' }), signatureFields: ['parameters'] },
    { type: 'Type', nodeTypes: ['enum_definition'], field: 'name' },
    { type: 'Variable', nodeTypes: ['signal_statement', 'const_statement'],
      extractSymbolInfo: ({ node }) => (isMember(node) ? { name: node.childForFieldName('name')?.text ?? '' } : null) },
  ],
  refs: { references: [] },
};
