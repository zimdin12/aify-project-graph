// Which files a collection was made of, and whether they are still the same. What a language server confirmed is true of
// exactly those files, so a stored collection may only be used again while every one of them holds what it held then.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { getChangedFilesSync, getDirtyFileEntriesSync, getHeadCommitSync, getUncommittedTrackedSync } from '../freshness/git.js';
import { isCmakeFile } from '../ingest/frameworks/cmake.js';
import { isDocument, sweepFileKind } from '../ingest/sweep.js';
import { languageOfExtension, LSP_LANGUAGE_BY_EXTENSION, serverOfLanguage } from '../language-registry.js';
import { existsWithExactCase } from '../freshness/path-exists.js';

const SERVERS = new Set(Object.values(LSP_LANGUAGE_BY_EXTENSION));
const MAX_HASHED_BYTES = 5_000_000;
/** The value of a file that was edited while the collection ran: nobody knows which text the server read. */
const UNKNOWN_TEXT = 'unknown';

/**
 * Whether a change in `path` can make a link that a server for `language` confirmed point elsewhere. Any code its server
 * reads can: a call reaches its target through the files in between, so unchanged ends prove nothing. So can a file that
 * is neither code nor prose, such as a configuration, and in C++ any text at all, because `#include` takes it.
 * A file that git does not track counts only as code or as a configuration: logs and build output come and go.
 */
export function canChangeBinding(path, language, { untracked = false } = {}) {
  const extension = extname(path).toLowerCase();
  const written = languageOfExtension(extension);
  const server = serverOfLanguage(written);
  const known = SERVERS.has(language);
  if (server) return server === language || !known;
  if (written) return !untracked && (language === 'cpp' || !known);
  if (isProse(path, extension)) return false;
  return !untracked || isConfiguration(path, extension);
}

// Projects configure in `.txt` as well: CMakeLists.txt, compile_flags.txt, requirements.txt.
const isProse = (path, extension) => isDocument(path) && extension !== '.txt';
const isConfiguration = (path, extension) => extension === '' || sweepFileKind(path)?.type === 'Config' || isCmakeFile(path) || basename(path) === 'compile_flags.txt';

/** What a file holds right now, as one short value. A very large file is known by its size and time instead. */
export function contentKey(repoRoot, path) {
  if (!existsWithExactCase(repoRoot, path)) return 'absent';
  try {
    const { size, mtimeMs } = statSync(join(repoRoot, path));
    if (size > MAX_HASHED_BYTES) return `${size}@${mtimeMs}`;
    return createHash('sha256').update(readFileSync(join(repoRoot, path))).digest('hex');
  } catch { return null; }
}

/**
 * Runs `collect` and records in the collection's session what differed from its commit: `uncommitted`, a path to what
 * the file held. The record is left out when git cannot say, or when the commit moved while the server was reading.
 */
export async function recordingUncommitted({ projectRoot, language }, collect) {
  const before = uncommitted(projectRoot, language);
  const collection = await collect();
  const after = before && uncommitted(projectRoot, language);
  if (after && collection && before.commit === after.commit) {
    const files = { ...before.files };
    for (const [path, text] of Object.entries(after.files)) if (before.files[path] !== text) files[path] = UNKNOWN_TEXT;
    for (const path of Object.keys(before.files)) if (!(path in after.files)) files[path] = UNKNOWN_TEXT;
    collection.session = { ...collection.session, uncommitted: files };
  }
  return collection;
}

function uncommitted(repoRoot, language) {
  try {
    const files = uncommittedInputs(getUncommittedTrackedSync(repoRoot), getDirtyFileEntriesSync(repoRoot), language);
    return files && { commit: getHeadCommitSync(repoRoot), files: Object.fromEntries(files.map((path) => [path, contentKey(repoRoot, path)])) };
  } catch { return null; }
}

/** The paths that differ from HEAD and can change a link of `language`, or null when git could not say. */
function uncommittedInputs(tracked, dirtyEntries, language) {
  const untracked = dirtyEntries.filter((entry) => entry.untracked && canChangeBinding(entry.path, language, entry)).map((entry) => entry.path);
  return tracked && [...tracked.filter((path) => canChangeBinding(path, language)), ...untracked];
}

/**
 * Each stored collection with whether it `holds`: every file that can change its links holds what the server read, and
 * no newer collection of the same provider was made with other settings. A collection that did not record what it was
 * made of never holds. `dirtyEntries` is the refresh's own scan of uncommitted files; only the untracked ones are taken
 * from it, because it leaves out folders the graph ignores.
 */
export function collectionsWithStanding(collections, { repoRoot, commit, dirtyEntries }) {
  const committed = remember((from) => (from === commit ? [] : getChangedFilesSync(repoRoot, from, commit)));
  const tracked = collections.length ? getUncommittedTrackedSync(repoRoot) : [];
  const textNow = remember((path) => contentKey(repoRoot, path));
  const settings = new Map(collections.filter(({ freshnessValue }) => freshnessValue != null).map((collection) => [collection.provider, collection.freshnessValue]));
  const holds = ({ provider, language, indexedCommit, freshnessValue, uncommitted: then }) => {
    const moved = then && indexedCommit && committed(indexedCommit);
    const uncommittedNow = uncommittedInputs(tracked, dirtyEntries, language);
    if (!moved || !uncommittedNow || (settings.get(provider) ?? null) !== (freshnessValue ?? null)) return false;
    const differs = [...moved.filter((path) => canChangeBinding(path, language)), ...uncommittedNow, ...Object.keys(then)];
    return differs.every((path) => then[path] && then[path] === textNow(path));
  };
  return collections.map((collection) => ({ collection, holds: holds(collection) }));
}

function remember(compute) {
  const known = new Map();
  return (key) => { if (!known.has(key)) known.set(key, compute(key)); return known.get(key); };
}
