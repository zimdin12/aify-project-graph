// The links a language server confirmed. A build removes them with every other link, but the records of the collections
// they came from stay, so they can be put back without asking the server again, while they are still true.
import { collectionsWithStanding } from '../code-intel/collected-from.js';
import { listCollections } from '../code-intel/query.js';
import { resynthesizeLspEdgesFromCollection } from '../ingest/code-intel/importer.js';

/** Every stored collection with whether its links are still true. The files and the collections decide that and nothing else, so a refresh and a forced build agree. */
export function standingOfCollections(db, now) {
  return now.commit ? collectionsWithStanding(listCollections(db), now) : [];
}

/** What the manifest keeps of it, by collection. */
export const recordOfStanding = (standing) => Object.fromEntries(standing.map(({ collection, holds }) => [collection.collectionId, holds]));

/** Whether the graph has links it must lose, or lacks links it may have again. An import puts a collection's links in, so one the last build did not know has them. */
export function linksMustMove(standing, recorded = {}) {
  return standing.some(({ collection, holds }) => (recorded[collection.collectionId] ?? true) !== holds);
}

/** Puts the links of each collection that holds back into a new graph. Returns how many. */
export function restoreVerifiedLinks(db, standing) {
  // A file that is ignored now has no place in the graph, whatever was collected from it.
  const inGraph = new Set(db.all("SELECT file_path FROM nodes WHERE type = 'File'").map((row) => row.file_path));
  let restored = 0;
  for (const { collection } of standing.filter(({ holds }) => holds)) {
    restored += resynthesizeLspEdgesFromCollection(db, { collectionId: collection.collectionId, onlyFiles: inGraph }).edgesCreated;
  }
  return restored;
}

/** What a full rebuild tells its caller when the newest collection no longer holds, or null. */
export function lostVerifiedLinks(standing, commit) {
  const newest = standing.at(-1);
  if (!newest || newest.holds) return null;
  const { collectionId, collectedAt, indexedCommit } = newest.collection;
  console.warn(`[aify-project-graph] this rebuild DROPPED the LSP-verified trust spine: files changed since the collection at ${String(indexedCommit ?? '?').slice(0, 7)} `
    + `(HEAD is ${commit.slice(0, 7)}), so its evidence cannot be re-stamped as verified. Run graph_collect_code_intel to restore it — until then caller sets are heuristic-only.`);
  return {
    collectionId,
    collectedAt: collectedAt ?? null,
    indexedCommit: indexedCommit ?? null,
    currentCommit: commit,
    hint: 'run graph_collect_code_intel to rebuild the [lsp✓] trust spine — until then caller sets are heuristic-only and cannot attest exhaustiveness',
  };
}
