import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import {
  isIgnoredDirName,
  loadEffectiveIgnoredDirs,
  normalizeRepoRelativePath,
  pathContainsIgnoredDir,
} from '../ingest/ignored-dirs.js';

// ⛔ A SYNCHRONOUS READER EXISTS BECAUSE ONE CALLER CANNOT AWAIT. The structural digest is captured
// inside the rebuild transaction, and it must re-read HEAD there to prove the commit it is about to
// publish under has not moved since the run began. Same shape as getDirtyFileEntries below: the
// async form is the wrapper, and the work was always synchronous.
export function getHeadCommitSync(repoRoot) {
  return execGit(repoRoot, ['rev-parse', 'HEAD']).trim();
}

export async function getHeadCommit(repoRoot) {
  return getHeadCommitSync(repoRoot);
}

export async function getDirtyFileEntries(repoRoot) {
  return getDirtyFileEntriesSync(repoRoot);
}

export async function getDirtyFiles(repoRoot) {
  const entries = await getDirtyFileEntries(repoRoot);
  return entries.map((entry) => entry.path);
}

export function getDirtyFileEntriesSync(repoRoot) {
  // -z: without it git puts quotes around a name with a space and writes "ü" as "\303\274", so the file is never found.
  // --no-renames: a moved file is its old and its new name, each an entry of its own.
  const stdout = execGit(repoRoot, ['status', '--porcelain', '--no-renames', '-z']);
  // Git has applied its own rules to what it names here, and names a tracked file whatever they say. So only our own names
  // are left to apply. A folder git names as a whole is walked, and that walk needs the full rule; it is read only then.
  const ownIgnores = loadEffectiveIgnoredDirs(repoRoot, { skipGitignore: true });
  let fullIgnores;
  const ignoredDirs = () => (fullIgnores ??= loadEffectiveIgnoredDirs(repoRoot));

  return stdout
    .split('\0')
    .map(parseStatusLine)
    .filter(Boolean)
    .flatMap((entry) => expandEntry(repoRoot, entry, ignoredDirs))
    .map((entry) => ({
      ...entry,
      path: normalizeRepoRelativePath(entry.path),
    }))
    .filter((entry) => entry.path)
    // ⛔ ONLY WALK OUTPUT IS RE-FILTERED. Measured on this repository before the fix, on an otherwise
    // clean tree: `git status --porcelain` reported " M docs/evidence/suite/latest.log" and this
    // function returned []. `.gitignore` carries `*.log` at line 4 and the negation
    // `!docs/evidence/suite/*.log` at line 11 — written deliberately so suite evidence could be
    // committed. Git honours that negation; `pathContainsIgnoredDir` does not, so the file this
    // project uses as its own push evidence was invisible to the freshness machinery and
    // `graph_packet` rendered `dirty=0` on a dirty tree. A dirty count that reads LOW is the
    // fail-open direction: it tells an agent the snapshot agrees with the source when it does not.
    .filter((entry) => !pathContainsIgnoredDir(entry.path, entry.fromExpansion ? ignoredDirs() : ownIgnores))
    // `fromExpansion` is internal routing, not part of this function's contract.
    .map(({ fromExpansion, ...entry }) => entry);
}

export function getDirtyFilesSync(repoRoot) {
  return getDirtyFileEntriesSync(repoRoot).map((entry) => entry.path);
}

// TRACKED modifications only — the one dirty number that means "the snapshot may
// disagree with the source it was built from." Untracked files were never in the
// graph, so they cannot make an indexed file stale.
//
// Field report (2026-07-27): on a tree with 0 tracked modifications and 592
// untracked files, graph_packet printed `dirty=592` while the read-verb warning
// printed nothing, for the same tree at the same commit. Two numbers for one
// question is worse than either number alone: the agent cannot tell which verb is
// lying. Every surface that reports a dirty COUNT to influence trust routes
// through here.
export function getTrackedDirtyFilesSync(repoRoot) {
  return getDirtyFileEntriesSync(repoRoot)
    .filter((entry) => !entry.untracked)
    .map((entry) => entry.path);
}

export async function getChangedFiles(repoRoot, fromRef, toRef = 'HEAD') {
  return getChangedFilesSync(repoRoot, fromRef, toRef);
}

// Shared sync git-diff name-only helper. Used by verify mode (which stays
// sync) and the async getChangedFiles wrapper. Names come with -z, as in
// getDirtyFileEntriesSync.
//
// ⛔ RETURNS null WHEN THE DIFF COULD NOT BE COMPUTED — never [].
//
// `[]` means "these zero files changed". `null` means "I could not find out". They used to be the
// SAME VALUE, and the orchestrator read the second as the first:
//
//     HEAD..HEAD   -> []    a legitimate empty delta
//     bogus..HEAD  -> []    a failure
//
// With an unresolvable indexed commit the orchestrator found nothing to reindex, took its no-op
// path, and ADVANCED THE MANIFEST over code it had never read. Reproduced end to end, with a live
// control arm, in tests/integration/stale-commit-advances-manifest.test.js.
//
// ⚠ THE OLD CONTRACT — "so callers can degrade gracefully instead of throwing" — REMAINS CORRECT
// FOR ONE CALLER. packet-verify is a display path that documents its own degradation and now writes
// `?? []`. It was never correct for a caller deciding what to reindex. One failure policy cannot
// serve two callers with opposite needs, and `null` forces each to say which it is: null is not an
// array, so it cannot be silently spread, iterated or defaulted away.
//
// ★ AND NOTE WHAT THIS FUNCTION'S OWN HEADER ALREADY RECORDS, below: a rename leaking the old
// file's nodes, invisible to every per-file assertion in the suite and found only because a rebuild
// oracle disagreed with the incremental graph. The catch beneath was producing a SECOND instance of
// that same class — silent incompleteness that nothing in the suite could see.
export function getChangedFilesSync(repoRoot, fromRef, toRef = 'HEAD') {
  try {
    // ★★ `--no-renames` IS LOAD-BEARING. WITHOUT IT A RENAME LEAKS THE OLD FILE'S NODES.
    //
    // git applies rename detection to `diff` by DEFAULT, and `--name-only` then reports
    // only the DESTINATION path. Proven:
    //
    //     git mv src/oldname.js src/newname.js
    //     git diff --name-only          → src/newname.js
    //     git diff --no-renames --name-only → src/newname.js
    //                                         src/oldname.js
    //
    // The source path never entered the changed-file list, so the refresh loop never
    // called `deleteNodesForFile` on it and every node from the old path survived — File,
    // Module and every symbol in it.
    //
    // ⛔ WHAT THAT COSTS A READER: `graph_search` returns a symbol at a path that does not
    // exist; `code_intel_references` counts callers living in a deleted file; a
    // deletion-safety judgement is computed over phantom code. Confidently wrong, in the
    // direction of "there is more here than there is".
    //
    // ★ FOUND BY THE INCREMENTAL-VS-REBUILD ORACLE ON ITS FIRST RUN, which is the whole
    // argument for that oracle: every per-file assertion in the suite passed throughout.
    // The incremental graph and a clean rebuild simply disagreed, and nothing had ever
    // compared them. A plain delete was handled correctly — only a RENAME hid, because
    // only a rename is something git helpfully collapses for you.
    const stdout = execGit(repoRoot, ['diff', '--no-renames', '--name-only', '-z', `${fromRef}..${toRef}`]);
    return stdout.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Every path that differs from HEAD and that git does not ignore: staged, edited, deleted, or not tracked. Unlike
 * getDirtyFileEntriesSync it keeps the folders the graph leaves out, because a compiler reads them all the same. Null
 * when git cannot say.
 */
export function getUncommittedPathsSync(repoRoot) {
  try {
    const listed = [['diff', '--no-renames', '--name-only', '-z', 'HEAD'], ['ls-files', '--others', '--exclude-standard', '-z']];
    return listed.flatMap((args) => execGit(repoRoot, args).split('\0').filter(Boolean));
  } catch {
    return null;
  }
}

// `git status` and `git diff` write the index back when they can, and for that moment another git command, a commit or a
// merge somebody is waiting for, finds it locked. Reading never needs that.
function execGit(repoRoot, args) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
}

// P5-5: worktree detection + redirect.
//
// A linked git worktree (`git worktree add`) is frequently ephemeral — agents
// spin one up for a task and delete it on session end. If the MCP server runs
// inside such a worktree and resolves `.aify-graph` relative to the worktree
// root, it either (a) builds a graph that vanishes with the worktree, or worse
// (b) clobbers the parent checkout's graph if the worktree shares it. We detect
// the linked-worktree case and REDIRECT `.aify-graph` resolution to the MAIN
// working tree's root, where the durable graph lives.
//
// Detection: in a linked worktree, `--git-dir` points at
// `<main>/.git/worktrees/<name>` while `--git-common-dir` points at the shared
// `<main>/.git`. They differ → linked worktree. The main working tree root is
// the parent of the common git dir (for a standard `<main>/.git` layout). We
// return that as `mainRoot`. Bare repos / detached `.git` files are handled by
// falling back to no redirect (mainRoot=null) rather than guessing wrong.
//
// Returns:
//   { isWorktree: false, mainRoot: null }                      — not a worktree
//   { isWorktree: true,  mainRoot: '<abs>' | null, ... }       — linked worktree
export function detectWorktree(repoRoot, { exec = execGit } = {}) {
  const out = { isWorktree: false, mainRoot: null, gitDir: null, commonDir: null };
  let gitDir;
  let commonDir;
  try {
    gitDir = exec(repoRoot, ['rev-parse', '--git-dir']).trim();
    commonDir = exec(repoRoot, ['rev-parse', '--git-common-dir']).trim();
  } catch {
    return out; // not a git repo, or git unavailable → no redirect
  }
  if (!gitDir || !commonDir) return out;

  // Normalize both to absolute paths. git may return either relative (to
  // repoRoot) or absolute paths depending on version/platform.
  const absGit = resolve(repoRoot, gitDir);
  const absCommon = resolve(repoRoot, commonDir);
  out.gitDir = absGit;
  out.commonDir = absCommon;

  if (absGit === absCommon) return out; // main working tree — no redirect

  out.isWorktree = true;
  // The common dir is the shared git dir, typically `<mainRoot>/.git`. Its
  // parent is the main working tree root. Guard the conventional layout; if
  // the basename isn't `.git` we can't safely infer the root, so leave it null
  // (caller falls back to a notice instead of a redirect).
  const commonBase = absCommon.replace(/[\\/]+$/u, '');
  if (/[\\/]\.git$/u.test(commonBase) || commonBase.endsWith('.git')) {
    out.mainRoot = dirname(commonBase);
  }
  return out;
}

// Resolve the directory that should own `.aify-graph` for a given checkout.
// If `repoRoot` is a linked worktree that has NO `.aify-graph` of its own, and
// we can locate the main working tree root, redirect there. Otherwise keep the
// worktree's own root (an intentional per-worktree graph is respected, and a
// main checkout is never redirected). Opt-out via APG_NO_WORKTREE_REDIRECT=1.
//
// Returns { root, redirected: boolean, isWorktree: boolean, mainRoot }.
export function resolveGraphRoot(repoRoot, { env = process.env, fsExists = existsSync, exec = execGit } = {}) {
  const result = { root: repoRoot, redirected: false, isWorktree: false, mainRoot: null };
  if (env?.APG_NO_WORKTREE_REDIRECT === '1') return result;

  const wt = detectWorktree(repoRoot, { exec });
  result.isWorktree = wt.isWorktree;
  result.mainRoot = wt.mainRoot;
  if (!wt.isWorktree || !wt.mainRoot) return result;

  // If the worktree already has its own graph, honor it (don't hijack an
  // intentional per-worktree build).
  if (fsExists(join(repoRoot, '.aify-graph'))) return result;

  // Only redirect when the main root actually has a graph to serve.
  if (fsExists(join(wt.mainRoot, '.aify-graph'))) {
    result.root = wt.mainRoot;
    result.redirected = true;
  }
  return result;
}

function parseStatusLine(line) {
  const status = line.slice(0, 2);
  const filePath = line.slice(3);
  if (!filePath) return null;
  return {
    status,
    path: filePath,
    untracked: status === '??',
  };
}

// ⛔ WHO NAMED THIS PATH — GIT, OR OUR OWN DIRECTORY WALK? The two need opposite treatment, and
// collapsing them is what made a tracked file invisible.
//
// A path git NAMED is already ignore-correct by git's evaluation: git does not apply .gitignore to
// tracked files at all, and does not list ignored untracked ones. Re-filtering those through our own
// approximation can only DROP what git deliberately reported.
//
// A path our WALK produced is different. Git reports an untracked directory as one `?? dir/` entry,
// so the files inside it never passed git's per-file check and genuinely do need filtering.
//
// `fromExpansion` carries that distinction to the filter instead of leaving it to be guessed.
function expandEntry(repoRoot, entry, ignoredDirs) {
  const normalized = normalizeRepoRelativePath(entry.path);
  if (!entry.untracked || !normalized.endsWith('/')) {
    return [{ ...entry, path: normalized, fromExpansion: false }];
  }
  return expandUntrackedDirectory(repoRoot, normalized, ignoredDirs())
    .map((path) => ({ ...entry, path, fromExpansion: true }));
}

function expandUntrackedDirectory(repoRoot, relDir, ignoredDirs) {
  const absDir = join(repoRoot, relDir);
  if (!existsSync(absDir)) return [relDir];
  const out = [];
  const walk = (absPath, relPath) => {
    const entries = readdirSync(absPath, { withFileTypes: true });
    for (const entry of entries) {
      const nextAbs = join(absPath, entry.name);
      const nextRel = normalizeRepoRelativePath(join(relPath, entry.name));
      if (entry.isDirectory()) {
        if (isIgnoredDirName(entry.name, ignoredDirs) || pathContainsIgnoredDir(nextRel, ignoredDirs)) continue;
        walk(nextAbs, nextRel);
      } else {
        out.push(nextRel);
      }
    }
  };
  walk(absDir, relDir);
  return out.length > 0 ? out : [relDir];
}
