// `apg index [dir]`: enable a project's code graph with one explicit command (#2).
//
// The dashboard tells an agent how to enable a graph instead of a read building one; these are the steps it relays,
// and `enableSteps` is their one source. Unlike scripts/reindex.mjs, the git-hook payload that must never fail a git
// operation, this command is a step someone runs on purpose, so a failed build exits non-zero with its reason.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { discoverCompileDbCandidates } from '../../mcp/stdio/code-intel/compile-db.js';

const APG = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..').replaceAll('\\', '/');

/** The two commands that enable and then keep current a graph for `repoRoot`, with this host's real paths. PURE. */
export function enableSteps(repoRoot) {
  const repo = String(repoRoot).replaceAll('\\', '/');
  return [`node "${APG}/bin/apg.js" index "${repo}"`, `node "${APG}/scripts/install-graph-hook.mjs" "${repo}"`];
}

// The C++ collection is named beside the two enable steps, not as a third (#19). It is optional and can take minutes on
// a large repository, and the provider answer's `enable` is exactly the two steps that make a graph exist
// (docs/schemas/provider-answer.v1.schema.json). It is offered where clangd collection can run: a repository with a
// compile_commands.json, found the way the collector finds one.
/** The optional command that adds compiler-checked C++ edges to `repoRoot`'s graph, or null where it cannot run. */
export function codeIntelStep(repoRoot) {
  if (discoverCompileDbCandidates(repoRoot).length === 0) return null;
  const repo = String(repoRoot).replaceAll('\\', '/');
  return `node "${APG}/bin/apg.js" code-intel collect cpp --scope all --import --project-root "${repo}"`;
}

/** The sentence that offers `codeIntelStep`, or '' where there is none. */
export function codeIntelOffer(repoRoot) {
  const step = codeIntelStep(repoRoot);
  return step === null ? '' : `optional, for compiler-checked C++ callers once the graph exists (can take minutes on a large repository): ${step}`;
}

/** @returns {Promise<number>} the exit code */
export async function runIndexCmd(argv, { print = console.log, build = buildGraph } = {}) {
  const top = gitTopLevel(resolve(argv[0] ?? process.cwd()));
  if (top === null) {
    print(`apg index: ${resolve(argv[0] ?? process.cwd())} is not a git repository, so nothing was written`);
    return 1;
  }
  if (excludeIfNotIgnored(top)) print(`apg index: added .aify-graph/ to ${gitPath(top, 'info/exclude')}`);
  let notRead;
  try {
    notRead = await build(top);
  } catch (error) {
    print(`apg index: the build failed: ${error?.message ?? error}`);
    return 1;
  }
  print(`apg index: built ${top}/.aify-graph`);
  if (notRead) print(notRead);
  print(`keep it current on every commit, pull and checkout: ${enableSteps(top)[1]}`);
  const offer = codeIntelOffer(top);
  if (offer !== '') print(offer);
  return 0;
}

// Returns the line about languages nothing reads. This is the refresh the hook payload runs too. Imported on use, so reading `enableSteps` does not load the indexer.
async function buildGraph(repoRoot) {
  const { refreshGraph } = await import('./refresh-graph.mjs');
  return (await refreshGraph(repoRoot)).notRead;
}

const git = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();

function gitTopLevel(dir) {
  try { return git(dir, ['rev-parse', '--show-toplevel']); } catch { return null; }
}

function gitPath(top, name) {
  return resolve(top, git(top, ['rev-parse', '--git-path', name]));
}

/** Add `.aify-graph/` to the local exclude file when nothing ignores it yet. Returns whether it wrote. */
function excludeIfNotIgnored(top) {
  try {
    git(top, ['check-ignore', '-q', '.aify-graph/']);
    return false; // exit 0: already ignored
  } catch (error) {
    if (error?.status !== 1) throw error; // 1 is "not ignored"; anything else is git failing, and is not hidden
  }
  const file = gitPath(top, 'info/exclude');
  mkdirSync(dirname(file), { recursive: true });
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  appendFileSync(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}.aify-graph/\n`);
  return true;
}
