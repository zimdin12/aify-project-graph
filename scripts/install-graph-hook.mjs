// scripts/install-graph-hook.mjs
//
// Installs a git hook on every event that moves HEAD (see AIFY_HOOKS), each
// incrementally reindexing the aify graph, so the graph is never behind HEAD
// (no per-read latency).
// Idempotent: replaces only the aify-delimited block, preserving any other hook
// content. Run: node <thisRepo>/scripts/install-graph-hook.mjs [targetRepoRoot]
// With --remove it takes the block out again and leaves every other line.
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';

export const AIFY_HOOK_MARKER = 'aify-project-graph post-commit reindex';
const BLOCK_OPENS = `# >>> ${AIFY_HOOK_MARKER} >>>`;
const BLOCK_CLOSES = `# <<< ${AIFY_HOOK_MARKER} <<<`;
const HERE = dirname(fileURLToPath(import.meta.url));
const REINDEX = join(HERE, 'reindex.mjs');

// Every git event that can move HEAD. post-commit alone misses the ways HEAD
// moves that are not a local commit — which is how a repo reaches 20 commits
// stale while the hook is installed and working exactly as designed.
export const AIFY_HOOKS = ['post-commit', 'post-merge', 'post-checkout', 'post-rewrite'];

function aifyBlock(reindexPath, hook) {
  const invoke = `node "${reindexPath}" "$(git rev-parse --show-toplevel)" "${hook}" >/dev/null 2>&1 &`;
  const lines = [
    BLOCK_OPENS,
    '# Auto-refresh the code graph when HEAD moves (best-effort, backgrounded).',
  ];
  if (hook === 'post-checkout') {
    // git passes $3=1 for a branch checkout, $3=0 for a file checkout.
    // Without this, `git checkout -- file` triggers a full reindex.
    lines.push('if [ "$3" = "1" ]; then');
    lines.push(`  ${invoke}`);
    lines.push('fi');
  } else {
    lines.push(invoke);
  }
  lines.push(BLOCK_CLOSES);
  return lines.join('\n');
}

/**
 * A hook file without our block, or null when it holds none. Only whole marker lines in pairs are taken for a block: with
 * one of them missing nobody can say where our lines end, so nothing is changed and the reader is told.
 * CRLF becomes LF, which /bin/sh needs.
 */
function withoutAifyBlock(path) {
  if (!existsSync(path)) return null;
  const lines = readFileSync(path, 'utf8').replace(/\r\n/g, '\n').split('\n');
  const rest = [];
  let inside = false;
  let blocks = 0;
  for (const line of lines) {
    const opens = line === BLOCK_OPENS;
    if (opens || line === BLOCK_CLOSES) {
      if (opens === inside) throw brokenBlock(path);
      inside = opens;
      blocks += opens ? 1 : 0;
    } else if (!inside) rest.push(line);
  }
  if (inside) throw brokenBlock(path);
  return blocks > 0 ? rest.join('\n') : null;
}

const brokenBlock = (path) => new HookInstallRefused(`${path} has only one of the two marker lines around our block, so it is not `
  + `clear where our lines end. No hook was changed. Take our lines out of that file by hand, then run this again. The markers are "${BLOCK_OPENS}" and "${BLOCK_CLOSES}".`);

/**
 * Where git reads this repository's hooks, asked of git rather than assumed.
 *
 * ⛔ FOUND BY the dashboard maintainer, 2026-10-17. This used to be `<repo>/.git/hooks`, always. aify-dashboard sets
 * core.hooksPath=.githooks, so the install reported success into a directory git never reads, and the index went
 * stale with the hooks "installed". `rev-parse --git-path hooks` answers with core.hooksPath (local or global)
 * applied, and with a worktree's hooks in its main checkout.
 *
 * @returns {{ dir: string, configured: boolean } | null} `configured` is true when git reads hooks from somewhere
 *   other than the repository's own hooks directory; null when git cannot answer (not a repository).
 */
export function hooksLocation(repoRoot) {
  const ask = (args) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const dir = resolve(repoRoot, ask(['rev-parse', '--git-path', 'hooks']));
    const own = resolve(repoRoot, ask(['rev-parse', '--git-common-dir']), 'hooks');
    return { dir, configured: dir !== own };
  } catch {
    return null;
  }
}

/** Why the hooks were not installed. Thrown, so a caller cannot read a refusal as a success. */
export class HookInstallRefused extends Error {
  constructor(message) {
    super(message);
    this.name = 'HookInstallRefused';
  }
}

/**
 * ⛔ A CONFIGURED HOOKS DIRECTORY IS REFUSED BY DEFAULT. It is often tracked and shared by everyone who clones the
 * repository, or by several repositories, and these hooks carry this machine's absolute reindex path. Pass
 * `intoHooksPath` to change it anyway, in either direction.
 */
function hooksToChange(targetRepoRoot, intoHooksPath) {
  const where = hooksLocation(targetRepoRoot);
  if (where === null) throw new HookInstallRefused(`${targetRepoRoot} is not a git repository git can read, so it has no hooks to change`);
  if (where.configured && !intoHooksPath) {
    throw new HookInstallRefused(
      `git reads this repository's hooks from ${where.dir} (core.hooksPath), not from its own hooks directory. That directory is often `
      + 'tracked, or shared by several repositories, and a hook of ours in it holds this machine\'s reindex path. Re-run with '
      + '--into-hooks-path to change it anyway, or refresh the index on commit some other way.',
    );
  }
  return AIFY_HOOKS.map((hook) => ({ hook, path: join(where.dir, hook) }));
}

export function installGraphHook(targetRepoRoot = process.cwd(), reindexPath = REINDEX, { intoHooksPath = false } = {}) {
  // Every file is read before the first is written, so a refusal leaves all of them as they were.
  const hooks = hooksToChange(targetRepoRoot, intoHooksPath).map(({ hook, path }) => ({ hook, path,
    others: withoutAifyBlock(path) ?? (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/g, '\n') : '#!/bin/sh\n') }));
  for (const { hook, path, others } of hooks) {
    const body = `${others.startsWith('#!') ? '' : '#!/bin/sh\n'}${others.replace(/\n+$/, '')}\n\n${aifyBlock(reindexPath, hook)}\n`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body, 'utf8');
    try { chmodSync(path, 0o755); } catch { /* windows: chmod is a noop */ }
  }
  return hooks.map(({ path }) => path);
}

/** Takes our block out of every hook git runs here. A hook that held nothing else goes; the others keep their lines. */
export function removeGraphHook(targetRepoRoot = process.cwd(), { intoHooksPath = false } = {}) {
  const ours = hooksToChange(targetRepoRoot, intoHooksPath).map(({ path }) => ({ path, others: withoutAifyBlock(path) }))
    .filter(({ others }) => others !== null);
  for (const { path, others } of ours) {
    if (others.trim() === '#!/bin/sh') rmSync(path);
    else writeFileSync(path, others.replace(/\n+$/, '\n'), 'utf8');
  }
  return ours.map(({ path }) => path);
}

// CLI entry
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const intoHooksPath = args.includes('--into-hooks-path');
  const target = args.find((a) => !a.startsWith('--')) || process.cwd();
  const remove = args.includes('--remove');
  try {
    const paths = remove ? removeGraphHook(target, { intoHooksPath }) : installGraphHook(target, REINDEX, { intoHooksPath });
    console.log(`${remove ? 'Removed' : 'Installed'} ${paths.length} aify reindex hooks:`);
    for (const p of paths) console.log(`  ${p}`);
  } catch (error) {
    if (!(error instanceof HookInstallRefused)) throw error;
    console.error(`${remove ? 'NOT REMOVED' : 'NOT INSTALLED'}: ${error.message}`);
    process.exitCode = 1;
  }
}
