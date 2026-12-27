// What a collection was made of, and whether that is still there. What a language server confirmed is true of the files it
// read, and nobody records which those were: a compiler follows includes into any folder and any kind of file, and a call
// can turn to another function while both its ends stay the same. So a stored collection is used again only while nothing
// that git can see differs. Rules about which files matter were tried and each let one through.
//
// Markdown is the one exception: half the commits of some projects change nothing else.
// What git ignores (installed packages, generated headers) is not seen.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { getChangedFilesSync, getHeadCommitSync, getUncommittedPathsSync } from '../freshness/git.js';
import { existsWithExactCase } from '../freshness/path-exists.js';

const MAX_HASHED_BYTES = 5_000_000;
/** More uncommitted files than this are not read at every refresh. A collection beside them is not used again. */
const MAX_UNCOMMITTED = 5_000;
/** The value of a file that was edited while the collection ran: nobody knows which text the server read. */
const UNKNOWN_TEXT = 'unknown';

const counts = (path) => extname(path).toLowerCase() !== '.md' && !path.startsWith('.aify-graph/');

/** What a file holds right now, as one short value. A very large file is known by its size and time instead. */
export function contentKey(repoRoot, path) {
  if (!existsWithExactCase(repoRoot, path)) return 'absent';
  try {
    const { size, mtimeMs } = statSync(join(repoRoot, path));
    if (size > MAX_HASHED_BYTES) return `${size}@${mtimeMs}`;
    return createHash('sha256').update(readFileSync(join(repoRoot, path))).digest('hex');
  } catch { return null; }
}

/** The files that count and differ from HEAD, tracked or not, or null when they cannot all be accounted for. */
function uncommittedFiles(repoRoot) {
  const paths = getUncommittedPathsSync(repoRoot)?.filter(counts) ?? null;
  return paths && paths.length <= MAX_UNCOMMITTED ? paths : null;
}

/**
 * Runs `collect` and records in the collection's session what differed from its commit: `uncommitted`, a path to what
 * the file held. The record is left out when git cannot say, or when the commit moved while the server was reading.
 */
export async function recordingUncommitted(repoRoot, collect) {
  const before = uncommitted(repoRoot);
  const collection = await collect();
  const after = before && uncommitted(repoRoot);
  if (after && collection && before.commit === after.commit) {
    const files = { ...before.files };
    for (const [path, text] of Object.entries(after.files)) if (before.files[path] !== text) files[path] = UNKNOWN_TEXT;
    for (const path of Object.keys(before.files)) if (!(path in after.files)) files[path] = UNKNOWN_TEXT;
    collection.session = { ...collection.session, uncommitted: files };
  }
  return collection;
}

function uncommitted(repoRoot) {
  try {
    const files = uncommittedFiles(repoRoot);
    return files && { commit: getHeadCommitSync(repoRoot), files: Object.fromEntries(files.map((path) => [path, contentKey(repoRoot, path)])) };
  } catch { return null; }
}

/**
 * Each stored collection with whether it `holds`: every file that counts holds what it held then, and no newer
 * collection of the same provider was made with other settings. A collection that did not record what it was made of
 * never holds.
 */
export function collectionsWithStanding(collections, { repoRoot, commit }) {
  const recorded = collections.some((collection) => collection.uncommitted);
  const uncommittedNow = recorded ? uncommittedFiles(repoRoot) : null;
  const committedSince = remember((from) => (from === commit ? [] : getChangedFilesSync(repoRoot, from, commit)));
  const textNow = remember((path) => contentKey(repoRoot, path));
  const settings = new Map(collections.filter(({ freshnessValue }) => freshnessValue != null).map((collection) => [collection.provider, collection.freshnessValue]));
  const holds = ({ provider, indexedCommit, freshnessValue, uncommitted: then }) => {
    if (!then || !uncommittedNow || !indexedCommit || (settings.get(provider) ?? null) !== (freshnessValue ?? null)) return false;
    const committed = committedSince(indexedCommit);
    return committed !== null && [...committed.filter(counts), ...uncommittedNow, ...Object.keys(then)]
      .every((path) => then[path] && then[path] === textNow(path));
  };
  return collections.map((collection) => ({ collection, holds: holds(collection) }));
}

function remember(compute) {
  const known = new Map();
  return (key) => { if (!known.has(key)) known.set(key, compute(key)); return known.get(key); };
}
