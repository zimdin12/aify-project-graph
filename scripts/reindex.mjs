// scripts/reindex.mjs — the single payload for the aify git refresh hooks.
// Usage: node scripts/reindex.mjs <repoRoot> [trigger]
//
// Refreshes EVERYTHING a reader depends on, not just the graph. The session-start
// skill tells agents to read .aify-graph/brief.agent.md first, and graph_health
// tracks brief + categorization staleness separately from graph staleness — so a
// payload that reindexed the graph alone would leave a fresh graph behind a stale
// brief while reporting success.
//
// Best-effort: always exits 0. A reindex failure must never fail a git operation.
import { join, resolve } from 'node:path';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { constants, setPriority } from 'node:os';
import { refreshGraph } from './lib/refresh-graph.mjs';
import { writeRefreshBreadcrumb, readRefreshBreadcrumb } from '../mcp/stdio/freshness/refresh-breadcrumb.js';

const repoRoot = resolve(process.argv[2] || process.cwd());
const trigger = process.argv[3] || 'manual';

if (trigger !== 'manual') keepOutOfTheWay();

/** Nobody waits for a refresh a git hook started, so it gives way to whatever else runs. The programs it starts do too. */
function keepOutOfTheWay() {
  // It refreshes a graph and never starts one: a hook also runs in every new worktree, which would get a graph of its own.
  if (!existsSync(join(repoRoot, '.aify-graph', 'graph.sqlite'))) process.exit(0);
  try { setPriority(constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* it then runs at normal priority */ }
}

// Appended history, complementary to the breadcrumb Task 2 adds: the breadcrumb
// answers "what happened last time", the log answers "has this been failing for
// a week". Inherited from the installer this task supersedes, which had it right.
function log(line) {
  try {
    // mkdir first: appendFileSync does not create parent directories.
    //
    // DEFENSIVE, NOT CORRECTIVE — and the distinction is worth recording. Task 1b's
    // implementer flagged that a failure before `.aify-graph/` exists would lose the
    // FAILED line to this function's own catch. Sound reasoning, but measured: it is
    // unreachable today. ensureFresh() creates `.aify-graph/` before anything that
    // can throw, including on a repoRoot that does not exist at all — both cases were
    // run with and without this line, and the log was written every time.
    //
    // Kept because log() should not depend on ensureFresh's internal ordering, which
    // is free to change. Not kept because it fixes a live bug; it does not.
    mkdirSync(join(repoRoot, '.aify-graph'), { recursive: true });
    appendFileSync(join(repoRoot, '.aify-graph', 'hook.log'),
      `[${new Date().toISOString()}] ${trigger}: ${line}\n`, 'utf8');
  } catch { /* logging must never be louder than the thing it records */ }
}

function head() {
  try {
    return execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  } catch { return null; }
}

// `from` is where the graph stood BEFORE this refresh — the previous breadcrumb's
// `to`, not the current HEAD, which has already moved by the time a hook runs.
const from = readRefreshBreadcrumb(repoRoot)?.to ?? null;

try {
  const { result, categorization, reindexMs, totalMs, notRead } = await refreshGraph(repoRoot);
  log(`${result?.nodes ?? '?'}N/${result?.edges ?? '?'}E in ${reindexMs}ms; `
    + `briefs+categorization in ${totalMs - reindexMs}ms (total ${totalMs}ms); `
    + `categorization=${categorization?.total ?? '?'}`);
  if (notRead) log(notRead);
  writeRefreshBreadcrumb(repoRoot, { trigger, from, to: head(), status: 'ok' });
  process.exit(0);
} catch (err) {
  log(`FAILED: ${err?.message ?? err}`);
  console.error(`[aify-project-graph] reindex failed: ${err?.message ?? err}`);
  writeRefreshBreadcrumb(repoRoot, { trigger, from, to: head(), status: 'failed', error: err?.message ?? String(err) });
  process.exit(0);
}
