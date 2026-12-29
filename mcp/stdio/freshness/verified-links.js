// The links a language server confirmed. A build removes them with every other link, but the records of the collections
// they came from stay, so they can be put back without asking the server again, while they are still true.
import { extname } from 'node:path';
import { apgCommand, quotedPath } from '../apg-command.js';
import { collectionsWithStanding } from '../code-intel/collected-from.js';
import { listCollections } from '../code-intel/query.js';
import { resynthesizeLspEdgesFromCollection } from '../ingest/code-intel/importer.js';
import { LSP_LANGUAGE_BY_EXTENSION } from '../language-registry.js';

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

/** How many confirmed links the graph has, by the language server that confirmed them. */
export function countVerifiedLinks(db) {
  const count = {};
  for (const { file, links } of db.all("SELECT source_file AS file, count(*) AS links FROM edges WHERE provenance = 'LSP_VERIFIED' GROUP BY source_file")) {
    const language = LSP_LANGUAGE_BY_EXTENSION[extname(file).toLowerCase()] ?? 'unknown';
    count[language] = (count[language] ?? 0) + links;
  }
  return count;
}

/** What a build tells its caller when the graph has fewer confirmed links after it than before, by language, or null. */
export function lostVerifiedLinks(before, after, { commit, repoRoot }) {
  const languages = Object.keys(before).filter((language) => (after[language] ?? 0) < before[language]).sort();
  if (languages.length === 0) return null;
  const stillConfirmed = Object.keys(after).filter((language) => !languages.includes(language)).sort();
  const lost = languages.map((language) => `${language} (${before[language]} before, ${after[language] ?? 0} now)`).join(', ');
  const kept = stillConfirmed.length ? ` The links of ${stillConfirmed.join(', ')} stay confirmed.` : '';
  const again = languages.map((language) => apgCommand(`code-intel collect ${language} --scope all --import --project-root ${quotedPath(repoRoot)}`)).join(' ; ');
  const hint = `files changed since the last collection, so [lsp✓] links went: ${lost}. Callers they confirmed are heuristic-only until the project is collected again: ${again}.${kept}`;
  console.warn(`[aify-project-graph] this build DROPPED LSP-verified links (HEAD is ${String(commit).slice(0, 7)}): ${hint}`);
  return { languages, stillConfirmed, before, after, currentCommit: commit, hint };
}
