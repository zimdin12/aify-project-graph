import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { getGitIgnored } from './git-candidates.js';

// Default directory names excluded from both file walking (orchestrator) and
// special-node sweeping (sweep). Kept here so they stay in sync.
//
// Rules of thumb:
// - VCS / tool metadata: .git, .claude, .codex, .opencode, .vs, .vscode, .idea
// - Package / dep caches: node_modules, vendor, __pycache__, .venv, venv, env, .pytest_cache, .tox
// - Build output / generated: build, dist, out, target, .next, .nuxt, .svelte-kit
// - Runtime scratch: .tmp, tmp
// - Our own graph dir: .aify-graph
// - Coverage artefacts: coverage, .nyc_output
//
// Projects that legitimately keep code under one of these names can opt back
// in via `.aifyinclude` at the repo root (one dirname per line). Projects
// that want additional exclusions on top of the defaults can list them in
// `.aifyignore` (bare dir names plus a gitignore-style glob/path subset).
// Both files are optional.
export const IGNORED_DIRS = new Set([
  '.git', '.aify-graph', '.claude', '.codex', '.opencode',
  '.vs', '.vscode', '.idea',
  'node_modules', 'vendor',
  '__pycache__', '.pytest_cache', '.tox', '.venv', 'venv', 'env',
  'build', 'dist', 'out', 'target', '_deps',
  '.next', '.nuxt', '.svelte-kit',
  '.tmp', 'tmp', '.codex_tmp', 'worktrees',
  'coverage', '.nyc_output',
]);

// Built-in path-segment patterns (not bare dir names). These are always applied
// on top of IGNORED_DIRS so a path is excluded even when one of its segments
// (e.g. `.claude`) is re-included via `.aifyinclude`. `.claude/worktrees/`
// holds agent worktree copies of the repo — stale duplicate first-party
// sources that pollute hotspots / shader loaders / digest (R2-2026-05-31 BUG 3).
// Kept narrow on purpose so real sources are never dropped.
export const BUILTIN_PATH_PATTERNS = [
  '.claude/worktrees',
];

const PREFIX_IGNORED_DIR_RULES = [
  { base: 'build', prefixes: ['build-', 'build_', 'cmake-build-'] },
  { base: 'dist', prefixes: ['dist-', 'dist_'] },
  { base: 'out', prefixes: ['out-', 'out_'] },
  { base: 'target', prefixes: ['target-', 'target_'] },
];

function parseDirList(contents) {
  return contents
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter(Boolean);
}

function normalizePattern(value) {
  return normalizeRepoRelativePath(value)
    .replace(/\/+$/u, '')
    .trim();
}

function isPathPattern(value) {
  return /[/*?[\]]/u.test(value);
}

// ⛔ COMPILED ONCE PER PATTERN. `pathMatchesPattern` calls this from inside a `.some()` over the
// path's segments, so before this cache a fresh RegExp was constructed for every segment, of every
// pattern, on every path tested. Measured 2026-09-03 at 7.27 s — 13.2% of a 55 s incremental index
// (docs/evidence/m3-freshness/FINDING-one-edit-costs-a-full-rebuild.md).
//
// ⚠ Safe to cache because this is a pure function of one string: the same pattern always compiles to
// the same expression, and the returned RegExp carries no /g or /y, so it holds no `lastIndex` state
// that a second caller could disturb.
const globCache = new Map();

function globToRegExp(pattern) {
  const cached = globCache.get(pattern);
  if (cached) return cached;
  const compiled = compileGlob(pattern);
  globCache.set(pattern, compiled);
  return compiled;
}

function compileGlob(pattern) {
  let out = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    const next = pattern[i + 1];
    if (ch === '*' && next === '*') {
      out += '.*';
      i += 1;
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  out += '$';
  return new RegExp(out, 'u');
}

function getPathPatterns(ignoredDirs) {
  return Array.isArray(ignoredDirs?.pathPatterns) ? ignoredDirs.pathPatterns : [];
}

function pathMatchesPattern(path, pattern) {
  const normalizedPath = normalizeRepoRelativePath(path);
  const normalizedPattern = normalizePattern(pattern);
  if (!normalizedPath || !normalizedPattern) return false;

  if (!normalizedPattern.includes('/')) {
    return normalizedPath
      .split('/')
      .some((segment) => globToRegExp(normalizedPattern).test(segment));
  }

  if (normalizedPath === normalizedPattern || normalizedPath.startsWith(`${normalizedPattern}/`)) {
    return true;
  }
  return globToRegExp(normalizedPattern).test(normalizedPath);
}

function safeRead(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Whether this file decides what is indexed, wherever in the tree it sits. */
export const isIgnoreRuleFile = (path) => /(?:^|[\\/])\.(?:gitignore|aifyignore|aifyinclude)$/u.test(path);

// Only for a folder without git; with git, git itself says what is ignored.
// Plan #17 F: parse a `.gitignore` for the same dir/path patterns we use
// for `.aifyignore`. Skips negation lines (`!pattern`) — we don't yet
// support gitignore's full re-include semantics, and dropping them is
// safer than misinterpreting. Skips lines that contain characters our
// glob translator does not support (`{`, `\\`).
function parseGitignoreFile(contents) {
  const lines = parseDirList(contents);
  const safe = [];
  for (const raw of lines) {
    if (raw.startsWith('!')) continue;        // gitignore re-include; not supported
    if (/[{\\]/.test(raw)) continue;          // glob alternations / escapes; not supported
    if (raw.startsWith('/')) safe.push(raw.replace(/^\/+/, '')); // anchored to repo root
    else safe.push(raw);
  }
  return safe;
}

// The one rule for which files belong to the graph: our own names (IGNORED_DIRS,
// plus .aifyignore, minus .aifyinclude), and what git ignores. A reader asks
// pathContainsIgnoredDir; isIgnoredDirName knows only our own names.
//
// What git ignores comes from git (`gitIgnored`), so "!" and "/" lines and a
// .gitignore in any folder count, and a tracked file is never left out by one.
// .aifyinclude takes a name off our own list only: a file git ignores stays out.
// Without git, our simple reading of the root .gitignore stands in; it skips
// "!" lines and unsupported glob constructs.
//
// APG_IGNORE_GITIGNORE=1 turns .gitignore off in both. `skipGitignore` is for a
// caller whose paths git has filtered already. Read at each refresh and not
// cached: it takes git 30 to 90 ms on the projects measured.
export function loadEffectiveIgnoredDirs(repoRoot, { env = process.env, skipGitignore = false } = {}) {
  const effective = new Set(IGNORED_DIRS);
  const pathPatterns = [...BUILTIN_PATH_PATTERNS.map((p) => normalizePattern(p))];
  const readsGitignore = env.APG_IGNORE_GITIGNORE !== '1' && !skipGitignore;
  const gitIgnored = readsGitignore ? getGitIgnored(repoRoot) : null;

  if (readsGitignore && !gitIgnored) {
    const gitignoreFile = safeRead(join(repoRoot, '.gitignore'));
    if (gitignoreFile) {
      for (const name of parseGitignoreFile(gitignoreFile)) {
        if (isPathPattern(name)) {
          pathPatterns.push(normalizePattern(name));
        } else {
          effective.add(name);
        }
      }
    }
  }

  const ignoreFile = safeRead(join(repoRoot, '.aifyignore'));
  if (ignoreFile) {
    for (const name of parseDirList(ignoreFile)) {
      if (isPathPattern(name)) {
        pathPatterns.push(normalizePattern(name));
      } else {
        effective.add(name);
      }
    }
  }

  const includeFile = safeRead(join(repoRoot, '.aifyinclude'));
  if (includeFile) {
    for (const name of parseDirList(includeFile)) {
      effective.delete(name);
      effective.add(`!${name}`);
    }
  }

  Object.defineProperty(effective, 'pathPatterns', { value: pathPatterns });
  Object.defineProperty(effective, 'gitIgnored', { value: gitIgnored });

  return effective;
}

/**
 * What is left out as one short value, to tell whether a graph was built with the same. From git's answer it takes the
 * folders and the files that `reads` accepts, so a new log file does not make every graph look at all files again.
 */
export function ignoreRulesHash(ignoredDirs, reads) {
  const byGit = [...ignoredDirs.gitIgnored ?? []].filter((path) => (path.endsWith('/') || reads(path)) && !ownRulesLeaveOut(path, ignoredDirs));
  return createHash('sha256').update(JSON.stringify([[...ignoredDirs].sort(), getPathPatterns(ignoredDirs), byGit.sort()])).digest('hex').slice(0, 16);
}

// Returns true if either override file exists — used by the freshness layer
// to decide whether to bust the TTL cache so config edits apply immediately.
export function hasAifyOverrides(repoRoot) {
  return existsSync(join(repoRoot, '.aifyignore'))
    || existsSync(join(repoRoot, '.aifyinclude'));
}

export function normalizeRepoRelativePath(path) {
  return String(path || '')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '');
}

export function isIgnoredDirName(name, ignoredDirs = IGNORED_DIRS) {
  const normalized = String(name || '').trim();
  if (!normalized) return false;
  if (ignoredDirs.has(`!${normalized}`)) return false;
  if (ignoredDirs.has(normalized)) return true;

  if (getPathPatterns(ignoredDirs).some((pattern) => !pattern.includes('/') && pathMatchesPattern(normalized, pattern))) {
    return true;
  }

  return PREFIX_IGNORED_DIR_RULES.some(({ base, prefixes }) => (
    ignoredDirs.has(base) && prefixes.some((prefix) => normalized.startsWith(prefix))
  ));
}

/** Whether the rules leave this file or folder out, by its own name or by a folder it is in. */
export function pathContainsIgnoredDir(path, ignoredDirs = IGNORED_DIRS) {
  const normalized = normalizeRepoRelativePath(path);
  if (!normalized) return false;
  return ownRulesLeaveOut(normalized, ignoredDirs) || gitLeavesOut(normalized, ignoredDirs.gitIgnored);
}

function gitLeavesOut(path, gitIgnored) {
  if (!gitIgnored?.size) return false;
  if (gitIgnored.has(path) || gitIgnored.has(`${path}/`)) return true;
  for (let end = path.indexOf('/'); end >= 0; end = path.indexOf('/', end + 1)) {
    if (gitIgnored.has(path.slice(0, end + 1))) return true;
  }
  return false;
}

function ownRulesLeaveOut(normalized, ignoredDirs) {
  if (getPathPatterns(ignoredDirs).some((pattern) => pathMatchesPattern(normalized, pattern))) {
    return true;
  }
  const segments = normalized.split('/').filter(Boolean);
  // Built-in ignored-dir rules are for directory segments only. Applying them
  // to the final filename wrongly drops real sources like `target_rollup.js`
  // because the basename starts with an ignored build prefix.
  const dirSegments = normalized.endsWith('/')
    ? segments
    : normalized.includes('/')
      ? segments.slice(0, -1)
    : segments;
  return dirSegments.some((segment) => isIgnoredDirName(segment, ignoredDirs));
}
