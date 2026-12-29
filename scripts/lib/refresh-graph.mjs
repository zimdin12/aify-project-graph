// The one refresh, for scripts/reindex.mjs (what the git hooks run, which must never fail a git operation) and for
// `apg index` (a step someone runs on purpose, which must fail loudly).
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ensureFresh } from '../../mcp/stdio/freshness/orchestrator.js';
import { unreadLanguagesNotice } from '../../mcp/stdio/query/language-support.js';

// Written by earlier versions and by nobody else. functionality.json and tasks.json, beside them, are people's own.
const NO_LONGER_WRITTEN = ['brief.md', 'brief.agent.md', 'brief.onboard.md', 'brief.plan.md', 'brief.json', 'unresolved-categorization.json'];

/** @returns {Promise<{ result, totalMs: number, notRead: string }>} throws on any failure */
export async function refreshGraph(repoRoot) {
  const started = Date.now();
  const result = await ensureFresh({ repoRoot });
  // An old brief left behind would go on describing an old commit.
  for (const name of NO_LONGER_WRITTEN) rmSync(join(repoRoot, '.aify-graph', name), { force: true });
  return { result, totalMs: Date.now() - started, notRead: unreadLanguagesNotice(repoRoot) };
}
