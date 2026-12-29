// What an import can name, by the language it is written in. A node that only shares the name is none of it:
// `#include <limits>` is not our function `limits`, and `import math` not our folder engine/math.
import { posix } from 'node:path';
import { probeWithExtensions, resolveImportSpecifier } from './import-resolution.js';

const FILE_TYPES = new Set(['File', 'Module', 'Document', 'Config', 'Schema', 'Entrypoint']);
/** An import of these names a file, and never something declared in one. The first three write its whole name. */
const WHOLE_NAME = new Set(['c_cpp', 'glsl', 'css']);
const FILE_NAMING = new Set([...WHOLE_NAME, 'ruby', 'js_ts']);

const withoutExtension = (path) => path.replace(/\.[^./]+$/u, '');

/** @param {{ family: string, written: string, nodeFamily: string }} import_ the languages of the import and of the node, and the import's name without quotes */
export function canBeImported(node, { family, written, nodeFamily }) {
  const isFile = FILE_TYPES.has(node.type);
  if (FILE_NAMING.has(family)) {
    const name = posix.basename(written);
    const file = posix.basename(node.file_path ?? '');
    if (WHOLE_NAME.has(family)) return isFile && node.type !== 'Module' && file === name;
    return isFile && (file === name || withoutExtension(file) === name);
  }
  if (family === 'python') return pythonNames(node, written, nodeFamily);
  // A Go import names a package: the module's path and then the folder's, so "fmt" is never a folder of ours.
  if (family === 'go') return node.type === 'Directory' && written.endsWith(`/${node.file_path}`);
  return isFile || node.type === 'Directory' || nodeFamily === family;
}

/** A module, a package at exactly the path written, or a name in a module when module and name are both written. */
function pythonNames(node, written, nodeFamily) {
  const dotted = written.replace(/^\.+/u, '');
  if (node.type === 'Directory') return node.file_path === dotted.replaceAll('.', '/');
  if (nodeFamily !== 'python') return false;
  return FILE_TYPES.has(node.type) || (dotted.includes('.') && `.${node.extra?.qname ?? ''}`.endsWith(`.${dotted}`));
}

/** Of the nodes with one path, the one that is the file: its File node, or for package.json and such the only one named like it. */
export function fileNodeAmong(nodes, path) {
  return nodes.find((node) => node.type === 'File')
    ?? nodes.find((node) => FILE_TYPES.has(node.type) && node.label === posix.basename(path)) ?? null;
}

/** The repository's file that a JavaScript or TypeScript import names, or null: a path that no file has belongs to a package. */
export function importedJsFile(written, importerFile, context) {
  return probeWithExtensions(written, context.fileSet) ?? resolveImportSpecifier({ specifier: written, importerFile, ctx: context });
}
