// Answer the dashboard's `uses` call: which files use one file, read from the text of the commit asked about.
//
//   args    { file, limit? }   file repository-relative; limit 1..1000 (5)
//   answer  { file, commit, language, users: [{ path, line, text, test }], matched: { product, test }, truncated,
//             ambiguous, cannotSee }
//
// Nothing here reads the index or the working tree, so the answer is never behind and never sees uncommitted work.
import { openCommit } from '../../mcp/stdio/query/commit-text.js';
import { COVERED_EXTENSIONS, ruleFor } from '../../mcp/stdio/query/file-uses.js';
import { supportLine, supportOf } from '../../mcp/stdio/query/language-support.js';
import { repoRelativeProblem } from './provider-paths.mjs';

export const USES_HOW = 'apg text search of the commit, no index: lines that name the file; a use, not a proven call, and not every use';
export const USES_LIMIT = Object.freeze({ fallback: 5, max: 1000 });
const TEXT_SHOWN = 160;

const refuse = (problem, reasonCode = 'invalid_request') => ({ ok: false, problem, reasonCode });

export function parseUsesArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return refuse('args must be an object');
  const extra = Object.keys(args).find((key) => !['file', 'limit'].includes(key));
  if (extra) return refuse(`args.${extra} is not supported by uses`);
  const pathProblem = repoRelativeProblem(args.file);
  if (pathProblem !== null) return refuse(pathProblem, 'path_outside_repository');
  const limit = args.limit === undefined ? USES_LIMIT.fallback : args.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > USES_LIMIT.max) return refuse(`args.limit must be an integer from 1 to ${USES_LIMIT.max}`);
  return { ok: true, value: { file: args.file, limit } };
}

export function readUses({ repoRoot, request: { file, limit }, head }) {
  const rule = ruleFor(file);
  if (!rule) {
    return { ...refuse(`no rule reads which files use ${file}; covered: ${COVERED_EXTENSIONS.join(' ')}`, 'language_unsupported'), unread: unreadFile(file) };
  }
  const commit = openCommit(repoRoot, head);
  const paths = commit.paths();
  if (!paths.has(file)) return refuse(`${file} is not in commit ${head}`, 'file_not_in_commit');

  const found = rule.find({ file, source: commit.read(file), paths, grep: commit.grep, read: commit.read }).filter(({ path }) => path !== file);
  const users = firstLinePerFile(found.filter(({ verdict }) => verdict === 'uses')).sort(productThenNearest(file));
  const known = new Set(users.map(({ path }) => path));
  const ambiguous = new Set(found.filter(({ verdict, path }) => verdict === 'ambiguous' && !known.has(path)).map(({ path }) => path));
  const tests = users.filter(({ test }) => test).length;
  return { ok: true, value: {
    file, commit: head, language: rule.language,
    users: users.slice(0, limit), matched: { product: users.length - tests, test: tests }, truncated: users.length > limit,
    ambiguous: ambiguous.size, cannotSee: [...rule.cannotSee],
  } };
}

/** Whether `file` is code this call does not read, with a line to show, or not code, or of a type nobody judged. */
function unreadFile(file) {
  const support = supportOf(file);
  if (support.kind !== 'code') return { kind: support.kind, language: support.extension || 'no extension' };
  return { kind: 'not_read', language: support.name, line: supportLine(support) };
}

function firstLinePerFile(lines) {
  const files = new Map();
  for (const { path, line, text } of lines) {
    const held = files.get(path);
    if (!held || line < held.line) files.set(path, { path, line, text: text.slice(0, TEXT_SHOWN), test: isTestPath(path) });
  }
  return [...files.values()];
}

/** Product files before tests; within each, those sharing the most folders with `file` first, then by path. */
function productThenNearest(file) {
  const folders = file.split('/').slice(0, -1);
  const shared = (path) => {
    const parts = path.split('/').slice(0, -1);
    const differs = folders.findIndex((folder, i) => folder !== parts[i]);
    return differs === -1 ? folders.length : differs;
  };
  return (a, b) => Number(a.test) - Number(b.test) || shared(b.path) - shared(a.path) || (a.path < b.path ? -1 : 1);
}

const isTestPath = (path) => /(?:^|\/)(?:tests?|__tests__|spec|e2e)\//iu.test(path)
  || /(?:[._-](?:test|tests|spec)|(?<=[a-z0-9])Test)\.[^/]+$/u.test(path) || /(?:^|\/)test_[^/]+$/u.test(path);
