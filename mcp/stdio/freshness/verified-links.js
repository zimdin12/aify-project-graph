// The links a language server confirmed. A build removes them with every other link, but the records of the collections
// they came from stay, so they can be put back without asking the server again.
import { getChangedFilesSync } from './git.js';
import { listCollections } from '../code-intel/query.js';
import { resynthesizeLspEdgesFromCollection } from '../ingest/code-intel/importer.js';

/**
 * Which of a collection's files still have valid evidence after HEAD moved.
 *
 * ⛔ FAILS CLOSED ON AN UNKNOWN CHANGE SET. `changedFiles` of null means the diff could not be
 * computed, and an unknown change set is NOT an empty one — returning everything there would
 * re-stamp evidence as compiler-verified on the strength of a failed command.
 *
 * @param {string[]} collectionFiles  files the collection holds records for
 * @param {Set<string>|null} changedFiles  files git says changed between the two commits
 */
export function salvageableFiles(collectionFiles, changedFiles) {
  if (!changedFiles) return new Set();
  return new Set((collectionFiles ?? []).filter((f) => f && !changedFiles.has(f)));
}

/**
 * Puts back the confirmed links of every stored collection, for the files that did not change since it was made. A line
 * number from an older text could land on other code, so a changed file's links stay out until the next collection.
 *
 * Returns what became of the newest collection, `{ collection, restored, files, unchanged, compared }`, or null when
 * there is none. `compared` is false when git could not say what changed, and then nothing is put back.
 */
export function restoreVerifiedLinks(db, { repoRoot, commit, dirtyFiles }) {
  return listCollections(db).map((collection) => restoreOne(db, { collection, repoRoot, commit, dirtyFiles })).at(-1) ?? null;
}

function restoreOne(db, { collection, repoRoot, commit, dirtyFiles }) {
  const { collectionId, indexedCommit } = collection;
  const moved = indexedCommit === commit ? [] : indexedCommit ? getChangedFilesSync(repoRoot, indexedCommit, commit) : null;
  const files = db.all('SELECT DISTINCT file FROM code_intel_records WHERE collection_id = $collectionId', { collectionId })
    .map((row) => row.file).filter(Boolean);
  const unchanged = salvageableFiles(files, moved && new Set([...moved, ...dirtyFiles]));
  const everything = indexedCommit === commit && unchanged.size === files.length;
  const { edgesCreated } = everything || unchanged.size > 0
    ? resynthesizeLspEdgesFromCollection(db, { collectionId, onlyFiles: everything ? null : unchanged }) : { edgesCreated: 0 };
  return { collection, restored: edgesCreated, files: files.length, unchanged: unchanged.size, compared: moved !== null };
}

/** What a full rebuild tells its caller when links were lost that only a new collection brings back, or null. */
export function lostVerifiedLinks({ collection, restored, files, unchanged, compared }, commit) {
  const from = String(collection.indexedCommit ?? '?').slice(0, 7);
  if (collection.indexedCommit === commit) {
    if (restored > 0) console.warn(`[aify-project-graph] restored ${restored} LSP-verified edge(s) from commit-current collection ${collection.collectionId} (rebuild preserved the trust spine)`);
    return null;
  }
  if (restored > 0) {
    console.warn(`[aify-project-graph] salvaged ${restored} LSP-verified edge(s) from ${unchanged} of ${files} file(s) unchanged since ${from}; `
      + `evidence for ${files - unchanged} changed file(s) was NOT re-stamped`);
  } else {
    console.warn(`[aify-project-graph] this rebuild DROPPED the LSP-verified trust spine: the stored collection was indexed at ${from} but HEAD is `
      + `${commit.slice(0, 7)}, so its evidence cannot be re-stamped as verified. Run graph_collect_code_intel to restore it — until then caller sets are heuristic-only.`);
  }
  return {
    collectionId: collection.collectionId,
    collectedAt: collection.collectedAt ?? null,
    indexedCommit: collection.indexedCommit ?? null,
    currentCommit: commit,
    // Both numbers, always: "restored" alone would read as whole, and nothing would hide that most of it survived.
    salvagedEdges: restored,
    salvageBasis: compared ? 'per_file_diff' : 'unavailable_diff_failed_closed',
    hint: restored > 0
      ? 'evidence for files that changed since the collection was NOT re-stamped — run graph_collect_code_intel to cover them; until then those symbols are heuristic-only'
      : 'run graph_collect_code_intel to rebuild the [lsp✓] trust spine — until then caller sets are heuristic-only and cannot attest exhaustiveness',
  };
}
