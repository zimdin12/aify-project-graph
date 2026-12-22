// Answer the dashboard's `languages` call: which languages one commit holds, and which lookups work for each.
//
//   args    {}
//   answer  { commit, languages: [{ name, extensions, files, level, reads, server, line? }], notCode, notJudged, frameworks }
//
// The languages come from the commit's file list, so no index is needed. The frameworks come from each plugin's own
// test, which reads the working tree.
import { FRAMEWORK_PLUGINS } from '../../mcp/stdio/ingest/frameworks/_registry.js';
import { serverInstalled } from '../../mcp/stdio/code-intel/backends.js';
import { openCommit } from '../../mcp/stdio/query/commit-text.js';
import { languagesIn } from '../../mcp/stdio/query/language-support.js';

export const LANGUAGES_HOW = 'apg file list of the commit, by file extension; frameworks by the files on disk';

export function parseLanguagesArgs(args) {
  const empty = args !== null && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0;
  return empty ? { ok: true, value: {} } : { ok: false, problem: 'languages takes no arguments: args must be {}', reasonCode: 'invalid_request' };
}

export async function readLanguages({ repoRoot, head, installed = (family) => serverInstalled(family, repoRoot) }) {
  const named = FRAMEWORK_PLUGINS.filter(({ framework }) => framework);
  const applies = await Promise.all(named.map((plugin) => plugin.detect({ repoRoot })));
  return { ok: true, value: {
    commit: head,
    ...languagesIn(openCommit(repoRoot, head).paths(), { installed }),
    frameworks: named.filter((_, i) => applies[i]).map(({ framework }) => ({ ...framework })),
  } };
}
