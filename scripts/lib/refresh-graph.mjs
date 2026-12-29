// The one refresh, for scripts/reindex.mjs (what the git hooks run, which must never fail a git operation) and for
// `apg index` (a step someone runs on purpose, which must fail loudly).
import { ensureFresh } from '../../mcp/stdio/freshness/orchestrator.js';
import { unreadLanguagesNotice } from '../../mcp/stdio/query/language-support.js';

/** @returns {Promise<{ result, totalMs: number, notRead: string }>} throws on any failure */
export async function refreshGraph(repoRoot) {
  const started = Date.now();
  const result = await ensureFresh({ repoRoot });
  return { result, totalMs: Date.now() - started, notRead: unreadLanguagesNotice(repoRoot) };
}
