// What this graph never read, for an answer that is about to say "not found".
//
// On a repository written mostly in a language with no extractor here, a miss for a real function read exactly like a
// miss for an invented one. So the dashboard's callers question looks for the name in the files the index does not
// read, and says where it is.
//
// Which files those are is computed, not listed: every text file in the commit, minus what the language registry and
// the file sweep cover. A language that gains an extractor leaves this note by itself.
import { execFileSync } from 'node:child_process';
import { extname } from 'node:path';
import { EXTENSION_ROWS } from '../language-registry.js';
import { sweepFileKind } from '../ingest/sweep.js';

const INDEXED = new Set(EXTENSION_ROWS.filter((row) => row.treeSitter).map((row) => row.ext));
const isRead = (path) => INDEXED.has(extname(path).toLowerCase()) || sweepFileKind(path) !== null;
const kindOf = (path) => extname(path).toLowerCase() || 'extensionless';

const TIMEOUT_MS = 5_000;
const KINDS_SHOWN = 3;

function countByKind(paths) {
  const counts = new Map();
  for (const path of paths) counts.set(kindOf(path), (counts.get(kindOf(path)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * Where `name` occurs, at `commit`, in text files the index does not read: `[{ path, line }]`, one per file. Null when
 * the search could not be made (a commit git cannot read, a timeout), which is not the same as finding nothing.
 */
export function occurrencesInUnreadFiles(repoRoot, name, commit) {
  let out;
  try {
    out = execFileSync('git', ['-C', repoRoot, 'grep', '-I', '-n', '-z', '-w', '-F', '--max-count=1', '-e', name, commit, '--', '.'],
      { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  } catch (error) {
    return error.status === 1 ? [] : null; // git's own exit for "no line matched"
  }
  const hits = [];
  // `commit:path NUL line NUL text LF`
  for (const [, path, line] of out.matchAll(/([^\0\n]+)\0(\d+)\0[^\n]*(?:\n|$)/gu)) {
    const file = path.slice(commit.length + 1);
    if (!isRead(file)) hits.push({ path: file, line: Number(line) });
  }
  return hits;
}

/** The sentence a miss for `symbol` adds, starting with a space, or '' when there is nothing to add. */
export function unreadFilesNote(repoRoot, symbol, commit) {
  // A qualified name is written in pieces, so its last piece is what the text holds. Anything else is not a name.
  const name = String(symbol ?? '').split(/::|\.|->|#/u).pop().trim();
  if (!/^[\p{L}_$][\p{L}\p{N}_$]{2,}$/u.test(name)) return '';
  const hits = occurrencesInUnreadFiles(repoRoot, name, commit);
  if (hits === null || hits.length === 0) return '';
  const kinds = countByKind(hits.map((hit) => hit.path));
  const shown = kinds.slice(0, KINDS_SHOWN).map(([kind, count]) => `${count} ${kind}`).join(', ');
  const first = hits.find((hit) => kindOf(hit.path) === kinds[0][0]);
  return ` NOT INDEXED HERE: "${name}" occurs in ${hits.length} file${hits.length === 1 ? '' : 's'} this graph does not read `
    + `(${shown}${kinds.length > KINDS_SHOWN ? ', others' : ''}), first ${first.path}:${first.line}. Search those files as text.`;
}
