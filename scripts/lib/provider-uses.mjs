// Answer the dashboard's `uses` call: which files use one file, read from the text of the commit asked about.
//
//   args    { file, limit? }   file repository-relative; limit 1..50 (5)
//   answer  { file, commit, language, users: [{ path, line, text, test }], matched: { product, test }, truncated,
//             ambiguous, cannotSee }
//
// Nothing here reads the index or the working tree, so the answer is never behind and never sees uncommitted work.
import { execFileSync } from 'node:child_process';
import { COVERED_EXTENSIONS, ruleFor } from './file-uses.mjs';
import { repoRelativeProblem } from './provider-paths.mjs';

export const USES_HOW = 'apg text search of the commit, no index: lines that name the file; a use, not a proven call, and not every use';
export const USES_LIMIT = Object.freeze({ fallback: 5, max: 50 });
const TEXT_SHOWN = 160;
const GIT = Object.freeze({ encoding: 'utf8', timeout: 20_000, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });

const refuse = (problem, reasonCode = 'invalid_request') => ({ ok: false, problem, reasonCode });

export function parseUsesArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return refuse('args must be an object');
  const extra = Object.keys(args).find((key) => !['file', 'limit'].includes(key));
  if (extra) return refuse(`args.${extra} is not supported by uses`);
  const pathProblem = repoRelativeProblem(args.file);
  if (pathProblem !== null) return refuse(pathProblem, 'path_outside_repository');
  const limit = args.limit ?? USES_LIMIT.fallback;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > USES_LIMIT.max) return refuse(`args.limit must be an integer from 1 to ${USES_LIMIT.max}`);
  return { ok: true, value: { file: args.file, limit } };
}

export function readUses({ repoRoot, request: { file, limit }, head }) {
  const rule = ruleFor(file);
  if (!rule) return refuse(`no rule reads which files use ${file}; covered: ${COVERED_EXTENSIONS.join(' ')}`, 'language_unsupported');
  const commit = openCommit(repoRoot, head);
  if (!commit.paths.has(file)) return refuse(`${file} is not in commit ${head}`, 'file_not_in_commit');

  const found = rule.find({ file, source: commit.read(file), ...commit }).filter(({ path }) => path !== file);
  const users = firstLinePerFile(found.filter(({ verdict }) => verdict === 'uses')).sort(productFirst);
  const known = new Set(users.map(({ path }) => path));
  const ambiguous = new Set(found.filter(({ verdict, path }) => verdict === 'ambiguous' && !known.has(path)).map(({ path }) => path));
  const tests = users.filter(({ test }) => test).length;
  return { ok: true, value: {
    file, commit: head, language: rule.language,
    users: users.slice(0, limit), matched: { product: users.length - tests, test: tests }, truncated: users.length > limit,
    ambiguous: ambiguous.size, cannotSee: [...rule.cannotSee],
  } };
}

/** The commit as the rules see it: its paths, one file's text, and a search over its lines. */
function openCommit(repoRoot, head) {
  const git = (...args) => execFileSync('git', ['-C', repoRoot, ...args], GIT);
  return {
    paths: new Set(git('ls-tree', '-r', '-z', '--name-only', head).split('\0').filter(Boolean)),
    read: (path) => git('show', `${head}:${path}`),
    grep: (literals, globs) => {
      let out;
      try {
        out = git('grep', '-I', '-n', '-z', '-F', ...literals.flatMap((literal) => ['-e', literal]), head, '--', ...globs);
      } catch (error) {
        if (error.status === 1) return []; // git's own exit for "no line matched"; anything else is a failed search
        throw error;
      }
      // `commit:path NUL line NUL text LF`
      return [...out.matchAll(/([^\0\n]+)\0(\d+)\0([^\n]*)(?:\n|$)/gu)]
        .map(([, path, line, text]) => ({ path: path.slice(head.length + 1), line: Number(line), text: text.trim(), indented: /^\s/u.test(text) }));
    },
  };
}

function firstLinePerFile(lines) {
  const files = new Map();
  for (const { path, line, text } of lines) {
    const held = files.get(path);
    if (!held || line < held.line) files.set(path, { path, line, text: text.slice(0, TEXT_SHOWN), test: isTestPath(path) });
  }
  return [...files.values()];
}

const productFirst = (a, b) => Number(a.test) - Number(b.test) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

const isTestPath = (path) => /(?:^|\/)(?:tests?|__tests__|spec|e2e)\//iu.test(path)
  || /(?:[._-](?:test|tests|spec)|(?<=[a-z0-9])Test)\.[^/]+$/u.test(path) || /(?:^|\/)test_[^/]+$/u.test(path);
