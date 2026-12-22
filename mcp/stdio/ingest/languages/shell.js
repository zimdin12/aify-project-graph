import { treeSitterExtensions } from '../../language-registry.js';
import Bash from 'tree-sitter-bash';

// Shell scripts: the functions they declare. No calls: a command's name says nothing about which script, program or
// function answers it. Which files source or start a script is answered from the text (query/file-uses.js).
export default {
  language: 'shell',
  parser: Bash,
  extensions: treeSitterExtensions('shell'),
  // Only declarations are read, so a whole-file watch must look at the text (scripts/lib/anchor-resolver.mjs).
  watchedAsText: true,
  confidence: { node: 0.9 },
  symbols: [{ type: 'Function', nodeTypes: ['function_definition'], field: 'name' }],
  refs: { references: [] },
};
