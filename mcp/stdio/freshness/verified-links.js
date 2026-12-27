// The links a language server confirmed. A build removes them with every other link, but the records of the collections
// they came from stay, so they can be put back without asking the server again, while they are still true.
import { collectionsWithStanding } from '../code-intel/collected-from.js';
import { listCollections } from '../code-intel/query.js';
import { resynthesizeLspEdgesFromCollection } from '../ingest/code-intel/importer.js';

/** Every stored collection with whether its links are still true. The files and the collections decide that and nothing else, so a refresh and a forced build agree. */
export function standingOfCollections(db, now) {
  if (!now.commit) return [];
  const withRecords = listCollections(db).filter(({ collectionId }) => db.get('SELECT 1 FROM code_intel_records WHERE collection_id = $collectionId LIMIT 1', { collectionId }));
  return collectionsWithStanding(withRecords, now);
}

/** What the manifest keeps of it, by collection. */
export const recordOfStanding = (standing) => Object.fromEntries(standing.map(({ collection, holds }) => [collection.collectionId, holds]));

/** An import puts a collection's links in, so one the last build did not know has them. */
const wasInGraph = (collection, recorded = {}) => recorded[collection.collectionId] ?? true;

/** Whether the graph has links it must lose, or lacks links it may have again. */
export function linksMustMove(standing, recorded) {
  return standing.some(({ collection, holds }) => wasInGraph(collection, recorded) !== holds);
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

/**
 * What a build tells its caller about the links that are gone, by language, or null. Those are the links it removed, and
 * after a full rebuild also those of a language whose newest collection no longer holds. A language that kept its links
 * is named as such, never as lost.
 */
export function lostVerifiedLinks(standing, { recorded, fullRebuild, commit }) {
  const newest = new Map(standing.map((entry) => [entry.collection.language, entry]));
  const lost = standing.filter((entry) => !entry.holds
    && (wasInGraph(entry.collection, recorded) || (fullRebuild && newest.get(entry.collection.language) === entry)));
  if (lost.length === 0) return null;
  const languages = distinctLanguages(lost);
  const stillConfirmed = distinctLanguages(standing.filter(({ holds }) => holds));
  const kept = stillConfirmed.length ? ` Links that still hold stay confirmed: ${stillConfirmed.join(', ')}.` : '';
  const hint = `run graph_collect_code_intel for ${languages.join(', ')}: its files or settings changed since that collection, so the [lsp✓] links were removed, and callers it had confirmed are heuristic-only until then.${kept}`;
  console.warn(`[aify-project-graph] this build DROPPED LSP-verified links (HEAD is ${commit.slice(0, 7)}): ${hint}`);
  return {
    languages,
    stillConfirmed,
    collections: lost.map(({ collection: { language, collectionId, collectedAt, indexedCommit } }) => ({ language, collectionId, collectedAt, indexedCommit })),
    currentCommit: commit,
    hint,
  };
}

const distinctLanguages = (standing) => [...new Set(standing.map(({ collection }) => collection.language))].sort();
