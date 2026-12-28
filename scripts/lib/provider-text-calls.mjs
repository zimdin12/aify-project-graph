// The calls of one name that the text of a commit shows, for a language whose calls the index does not read. Without
// this the answer said that no line calls something of that name, while the text had dozens.
import { extractFile } from '../../mcp/stdio/ingest/extractors/generic.js';
import { getLanguageConfig, hasLanguageConfig } from '../../mcp/stdio/ingest/languages/index.js';
import { openCommit } from '../../mcp/stdio/query/commit-text.js';
import { supportOf } from '../../mcp/stdio/query/language-support.js';
import { CODE_NODE_TYPES } from '../../mcp/stdio/storage/taxonomy.js';
import { askable } from './provider-lookups.mjs';

/**
 * `null` when the index reads the calls of this file's language, so its links are all there is to say. Otherwise the
 * `links`, one per line, and a `note` that says where they come from, or that nobody looked.
 */
export function callsFromText({ repoRoot, head, target }) {
  const config = getLanguageConfig(target.path);
  if (!config || config.refs.calls?.length) return null;
  const { name: language } = supportOf(target.path);
  if (!config.callsInText) return { links: [], note: `The index reads no calls in ${language}, so a 0 here says nothing: search the text.` };
  const { globs, isCall } = config.callsInText;
  const commit = openCommit(repoRoot, head);
  const lines = commit.grep([target.name], globs, '-w').filter(({ path, text }) => isCall(text, target.name, path));
  return {
    links: withCallingFunction(lines, commit),
    note: `The index reads no calls in ${language}. These lines of the text call something of this name; nothing checked that it is this one. A function that is handed over by its name, without a call, is not among them.`,
  };
}

/** The function comes from the same commit as the line: the index can be of other text, where that line number is in another one. */
function withCallingFunction(lines, commit) {
  const files = commit.readAll([...new Set(lines.map(({ path }) => path))].filter(hasLanguageConfig));
  const symbols = new Map([...files].map(([path, source]) => [path, symbolsIn(path, source)]));
  return lines.map(({ path, line, text }) => ({ path, line, text, anchor: anchorAround(symbols.get(path) ?? [], path, line) }));
}

function symbolsIn(path, source) {
  try {
    return extractFile({ filePath: path, source, config: getLanguageConfig(path) }).nodes.filter(({ type }) => CODE_NODE_TYPES.includes(type));
  } catch {
    return []; // A file the parser refuses still shows its line; only the function is unknown.
  }
}

/** The smallest declaration around the line, by the name `callers` finds it with, or null. */
function anchorAround(symbols, path, line) {
  const size = (node) => node.end_line - node.start_line;
  const [around] = symbols.filter((node) => node.start_line <= line && line <= node.end_line).sort((a, b) => size(a) - size(b));
  if (!around) return null;
  const name = symbols.filter(({ label }) => label === around.label).length === 1 ? around.label : around.extra?.qname;
  return name ? askable({ kind: 'symbol', path, name }) : null;
}
