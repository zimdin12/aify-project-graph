// The calls of one name that the files of a commit hold. The index's links are not enough where no language server
// answered: a call it could not tie to a declaration is filed as a call to something outside the project, and in some
// languages it reads no calls at all. The answer then said that no line calls the name, while the text had dozens.
import { EXTRACTION_VERSION } from '../../mcp/stdio/freshness/orchestrator.js';
import { MAX_FILE_BYTES } from '../../mcp/stdio/freshness/read-files.js';
import { extractFile } from '../../mcp/stdio/ingest/extractors/generic.js';
import { getLanguageConfig, hasLanguageConfig } from '../../mcp/stdio/ingest/languages/index.js';
import { EXTENSION_ROWS } from '../../mcp/stdio/language-registry.js';
import { openCommit } from '../../mcp/stdio/query/commit-text.js';
import { supportOf } from '../../mcp/stdio/query/language-support.js';
import { ExtractionStore } from '../../mcp/stdio/storage/extraction-store.js';
import { CODE_NODE_TYPES, EXECUTION_FAMILY } from '../../mcp/stdio/storage/taxonomy.js';
import { askable } from './provider-lookups.mjs';
import { readAttestedSnapshot } from './provider-snapshot.mjs';

/**
 * `links`, one per line that calls something of the target's name, and a `note` where there is more to say than that. When git
 * cannot read the commit, the note says so: what the index and the server know is still an answer.
 */
export function callsInCommit(question) {
  try { return readCalls(question); } catch (error) {
    return { links: [], note: `Only the index's links are listed: the files of the commit could not be read (${String(error?.message ?? error).slice(0, 200)}), so calls may be missing. Nothing checked these.` };
  }
}

function readCalls({ repoRoot, head, target }) {
  const { refs, callsInText } = getLanguageConfig(target.path);
  const commit = openCommit(repoRoot, head);
  const read = (lines) => readFiles(commit.readAll([...new Set(lines.map(({ path }) => path))].filter(hasLanguageConfig)), { repoRoot, head });
  if (refs.calls?.length) return { links: parsedCalls({ commit, target, read }), note: null };
  const { name: language } = supportOf(target.path);
  if (!callsInText) return { links: [], note: `The index reads no calls in ${language}, so a 0 here says nothing: search the text.` };
  return {
    links: writtenCalls({ commit, target, read, ...callsInText }),
    note: `The index reads no calls in ${language}. These lines of the text call something of this name; nothing checked that it is this one. A function that is handed over by its name, without a call, is not among them.`,
  };
}

/** The calls the parser reads in each file that holds the name, in every language that can call the target's. */
function parsedCalls({ commit, target, read }) {
  const lines = commit.grep([target.name], relatedExtensions(target.path).map((ext) => `*${ext}`), '-w');
  return [...read(lines)].flatMap(([path, { source, nodes, refs }]) => {
    const text = source.split('\n');
    const called = new Set(refs.filter(({ relation, target: name }) => EXECUTION_FAMILY.includes(relation) && lastPart(name) === target.name).map((ref) => ref.source_line));
    return [...called].sort((a, b) => a - b).map((line) => ({ path, line, text: (text[line - 1] ?? '').trim(), anchor: anchorAround(nodes, path, line) }));
  });
}

/** The lines that the language's own rule takes for a call. */
function writtenCalls({ commit, target, read, globs, isCall }) {
  const lines = commit.grep([target.name], globs, '-w').filter(({ path, text }) => isCall(text, target.name, path));
  const files = read(lines);
  return lines.map(({ path, line, text }) => ({ path, line, text, anchor: anchorAround(files.get(path)?.nodes ?? [], path, line) }));
}

const lastPart = (name) => String(name).split(/::|->|\./u).pop();

/** Extensions of the target's language, and of those that share its language server: a header, or TypeScript beside JavaScript. */
function relatedExtensions(path) {
  const own = EXTENSION_ROWS.find(({ ext }) => path.toLowerCase().endsWith(ext));
  return EXTENSION_ROWS.filter(({ treeSitter, language, lsp }) => treeSitter !== null && (language === own.language || (lsp !== null && lsp === own.lsp))).map(({ ext }) => ext);
}

/**
 * What each file declares and calls, from the commit's own text and never from the index's lines: the index can be of other
 * text, where that line number is in another function. The last build keeps what it read, by the text it read it from, so
 * most files need no second parse.
 */
function readFiles(sources, { repoRoot, head }) {
  const paths = [...sources.keys()];
  const kept = readAttestedSnapshot({ repoRoot, head, capture: (db) => {
    const store = ExtractionStore.existing(db, EXTRACTION_VERSION);
    return { ok: true, value: { files: paths.map((path) => store?.read(path, sources.get(path)) ?? null) } };
  } });
  return new Map(paths.map((path, i) => [path, { source: sources.get(path), ...((kept.ok && kept.value.files[i]) || parsed(path, sources.get(path))) }]));
}

function parsed(path, source) {
  // The index does not read such a file either, so nothing in it can be asked about.
  if (Buffer.byteLength(source) > MAX_FILE_BYTES) return { nodes: [], refs: [] };
  try { return extractFile({ filePath: path, source, config: getLanguageConfig(path) }); } catch { return { nodes: [], refs: [] }; }
}

/** The smallest declaration around the line, by the name `callers` finds it with, or null. */
function anchorAround(nodes, path, line) {
  const symbols = nodes.filter(({ type }) => CODE_NODE_TYPES.includes(type));
  const size = (node) => node.end_line - node.start_line;
  const [around] = symbols.filter((node) => node.start_line <= line && line <= node.end_line).sort((a, b) => size(a) - size(b));
  if (!around) return null;
  const name = symbols.filter(({ label }) => label === around.label).length === 1 ? around.label : around.extra?.qname;
  return name ? askable({ kind: 'symbol', path, name }) : null;
}
