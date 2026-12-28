// Answer the dashboard's `documents` call: which documents of the commit hold some words.
//
//   args    { words }   1..12 literal texts, each matched without regard to case and also inside a longer word, but a
//                       number only as a whole: 30 is not in 300
//   answer  { commit, branch, searched, leftOut: [{ path, documents }], matched, truncated,
//             files: [{ path, heading, counts, inPath, together, line, text }] }
//
// The dashboard ranks; this lists every document that holds them all, each in its text or its path, in order of path. The words are searched here and
// never handed to git, so none can be an option or a path. Nothing reads the index or the working tree.
import { extractHeadings } from '../../mcp/stdio/ingest/sweep.js';
import { openCommit } from '../../mcp/stdio/query/commit-text.js';

export const DOCUMENTS_HOW = 'apg text search of the documents in the commit, no index; in their text or path, without regard to case, also inside longer words but not a number inside a longer one, no rank';
export const DOCUMENTS_LIMITS = Object.freeze({ words: 12, wordLength: 200, text: 200, bytes: 800_000 });
const BEFORE_MATCH = 60;
/** What an excerpt can show of a match, beside an ellipsis at either end. */
const SHOWN = DOCUMENTS_LIMITS.text - 2;

const TOP_LEVEL = /^[^/]+\.md$/iu;
const UNDER_DOCS = /^docs\/.*\.(?:md|tsv)$/iu;
/** Dependencies, build output, and whatever is hidden. */
const NO_DOCUMENTS = /(?:^|\/)(?:\.|(?:node_modules|dist|build|target|vendor)\/)/u;
/** Dated proof, retired designs and the list of past changes: documents, but not what is current. The part of a path that leftOut names. */
const LEFT_OUT = /^(?:docs\/(?:archive|evidence)(?=\/)|changelog[^/]*\.md$)/iu;

const refuse = (problem) => ({ ok: false, problem, reasonCode: 'invalid_request' });

export function parseDocumentsArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return refuse('args must be an object');
  const extra = Object.keys(args).find((key) => key !== 'words');
  if (extra) return refuse(`args.${extra} is not supported by documents`);
  const { words } = args;
  if (!Array.isArray(words) || words.length < 1 || words.length > DOCUMENTS_LIMITS.words) return refuse(`args.words must be a list of 1 to ${DOCUMENTS_LIMITS.words} texts`);
  const isWord = (word) => typeof word === 'string' && word.trim() !== '' && word.length <= DOCUMENTS_LIMITS.wordLength && !/\p{Cc}/u.test(word);
  if (!words.every(isWord)) return refuse(`each of args.words must be a text of 1 to ${DOCUMENTS_LIMITS.wordLength} characters on one line, not blank`);
  return { ok: true, value: { words: [...words] } };
}

export function readDocuments({ repoRoot, request: { words }, head }) {
  const commit = openCommit(repoRoot, head);
  const documents = [...commit.regularFiles()].filter(([path]) => (TOP_LEVEL.test(path) || UNDER_DOCS.test(path)) && !NO_DOCUMENTS.test(path));
  const searched = documents.filter(([path]) => !LEFT_OUT.test(path));
  const search = searchFor(words);
  const found = [...commit.readFiles(searched)].map(([path, text]) => search(path, text)).filter(Boolean).sort((a, b) => (a.path < b.path ? -1 : 1));
  const files = thatFit(found, DOCUMENTS_LIMITS.bytes);
  return { ok: true, value: {
    commit: head, branch: commit.branch(), searched: searched.length,
    leftOut: countEach(documents.map(([path]) => LEFT_OUT.exec(path)?.[0]).filter(Boolean)),
    matched: found.length, truncated: files.length < found.length, files,
  } };
}

/** `[{ path, documents }]`, in the order they first come: how often each path is in the list. */
const countEach = (paths) => [...new Set(paths)].map((path) => ({ path, documents: paths.filter((other) => other === path).length }));

/** `(path, text)` to the document's entry, or null where a word stands neither in the text nor in the path. */
function searchFor(words) {
  const literals = words.map((word) => (/^\p{Nd}+$/u.test(word) ? `(?<!\\p{Nd})${word}(?!\\p{Nd})` : word.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&')));
  const each = literals.map((literal) => new RegExp(literal, 'giu'));
  // At least one character that is no letter or digit, and at most one line break.
  const gap = '(?=[^\\p{L}\\p{N}])[^\\p{L}\\p{N}\\n]*(?:\\n[^\\p{L}\\p{N}\\n]*)?';
  // Only words with a letter or digit. A word such as "-" also fits into the gap, and over a table's rule of eighty dashes
  // the search would then try every way to share them out, for minutes.
  const spoken = literals.filter((_, i) => /[\p{L}\p{N}]/u.test(words[i]));
  const inOrder = new RegExp((spoken.length > 0 ? spoken : literals.slice(0, 1)).join(gap), 'iu');
  /** Where to look in the text, null where none of the words stands in it. */
  const place = (text, counts) => {
    if (counts.every((count) => count === 0)) return { together: false, line: null, text: null };
    const together = inOrder.exec(text);
    const { at, size } = together ? { at: together.index, size: together[0].length } : closest(each, text);
    return { together: together !== null, line: text.slice(0, at).split('\n').length, text: excerpt(text, at, size) };
  };
  return (path, source) => {
    const text = source.replace(/^\uFEFF/u, '');
    const [counts, inPath] = [[], []];
    for (const word of each) {
      const count = text.match(word)?.length ?? 0;
      const named = path.match(word) !== null;
      if (count === 0 && !named) return null;
      counts.push(count);
      inPath.push(named);
    }
    const heading = /\.md$/iu.test(path) ? extractHeadings(text).headings[0] : undefined;
    return { path, heading: heading === undefined ? null : cut(heading, DOCUMENTS_LIMITS.text), counts, inPath, ...place(text, counts) };
  };
}

/** The first and shortest stretch, of those one excerpt can show, that holds the most different words. */
function closest(each, text) {
  // Each word's next match, null after its last. A stretch starts at the first of them, and holds those that end soon enough.
  // The word it starts with is always in it, also one that is longer than an excerpt.
  const next = each.map((word) => { word.lastIndex = 0; return word.exec(text); });
  let best = { words: 0 };
  for (;;) {
    let at = Infinity;
    for (const match of next) at = Math.min(at, match?.index ?? Infinity);
    if (at === Infinity) return best;
    let [words, size] = [0, 0];
    for (let i = 0; i < next.length; i += 1) {
      if (next[i] === null) continue;
      const upTo = next[i].index + next[i][0].length - at;
      if (upTo <= SHOWN || next[i].index === at) [words, size] = [words + 1, Math.max(size, upTo)];
      if (next[i].index === at) next[i] = each[i].exec(text);
    }
    if (words > best.words || (words === best.words && size < best.size)) best = { words, at, size };
  }
}

/** What stands around a match of `size` characters at `at`, on one line, with an ellipsis where it was cut. */
function excerpt(text, at, size) {
  const { text: length } = DOCUMENTS_LIMITS;
  const start = Math.max(0, at - Math.max(0, Math.min(BEFORE_MATCH, SHOWN - size)));
  const end = start + 4 * length;
  // Without half a character at either end.
  const shown = oneLine(text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '')).trim();
  return cut(`${start > 0 ? '…' : ''}${shown}${end < text.length ? '…' : ''}`, length);
}

const oneLine = (text) => text.replace(/\s+/gu, ' ');

/** At most `length` characters, without half a character at the end. */
const cut = (text, length) => (text.length <= length ? text : `${text.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`);

function thatFit(files, bytes) {
  let used = 0;
  const end = files.findIndex((file) => (used += Buffer.byteLength(JSON.stringify(file)) + 1) > bytes);
  return end === -1 ? files : files.slice(0, end);
}
