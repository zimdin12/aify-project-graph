// The calls of one name that the text of a commit shows, for a language whose calls the index does not read. Without
// this the answer said that no line calls something of that name, while the text had dozens.
import { getLanguageConfig } from '../../mcp/stdio/ingest/languages/index.js';
import { openCommit } from '../../mcp/stdio/query/commit-text.js';
import { supportOf } from '../../mcp/stdio/query/language-support.js';
import { askable } from './provider-lookups.mjs';
import { readAttestedSnapshot } from './provider-snapshot.mjs';
import { GraphView, nodeEntry } from './provider-subgraph.mjs';

/**
 * `null` when the index reads the calls of this file's language, so its links are all there is to say. Otherwise the
 * `links`, one per line, and a `note` that says where they come from, or that nobody looked.
 */
export function callsFromText({ repoRoot, head, target }) {
  const config = getLanguageConfig(target.path);
  if (!config || config.refs.calls?.length) return null;
  const { name: language } = supportOf(target.path);
  if (!config.callsInText) return { links: [], note: `The index reads no calls in ${language}, so a 0 here says nothing: search the text.` };
  const { globs, isCall } = config.callsInText;
  const lines = openCommit(repoRoot, head).grep([target.name], globs, '-w').filter(({ path, text }) => isCall(text, target.name, path));
  return {
    links: withCallingFunction(lines, { repoRoot, head }),
    note: `The index reads no calls in ${language}. These lines of the text call something of this name; nothing checked that it is this one. A function that is handed over by its name, without a call, is not among them.`,
  };
}

function withCallingFunction(lines, { repoRoot, head }) {
  const around = readAttestedSnapshot({ repoRoot, head, capture: (db) => {
    const view = new GraphView(db, null);
    return { ok: true, value: lines.map(({ path, line }) => {
      const row = view.symbolAround(path, line);
      return row ? askable(nodeEntry(view, row).anchor) : null;
    }) };
  } });
  return lines.map(({ path, line, text }, i) => ({ path, line, text, anchor: around.ok ? around.value[i] : null }));
}
