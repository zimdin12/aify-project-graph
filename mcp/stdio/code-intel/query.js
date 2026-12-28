

export function getLatestCollection(db, opts = {}) {
  const lang = opts.language;
  const sql = lang
    ? `SELECT * FROM code_intel_collections WHERE language=$lang ORDER BY collected_at DESC LIMIT 1`
    : `SELECT * FROM code_intel_collections ORDER BY collected_at DESC LIMIT 1`;
  const row = lang ? db.get(sql, { lang }) : db.get(sql);
  return row ? collectionOf(row) : null;
}

/** Every stored collection, oldest first. */
export function listCollections(db) {
  return db.all('SELECT * FROM code_intel_collections ORDER BY collected_at').map(collectionOf);
}

function collectionOf(row) {
  let operations = {};
  try { operations = JSON.parse(row.operations_json || '{}'); } catch { /* ignore */ }
  // FIX A/B — readiness + reference-outcome signals. Prefer the dedicated
  // columns; fall back to operations._session (graphs that predate the
  // columns but were written by the new importer). NULL/undefined → unknown.
  const { uncommitted = null, ...sess } = operations._session || {};
  if (operations._session) operations._session = sess;
  const colReady = row.index_ready;
  const indexReady = colReady == null
    ? (sess.indexReady == null ? null : !!sess.indexReady)
    : colReady === 1;
  return {
    collectionId: row.collection_id,
    provider: row.provider,
    providerVersion: row.provider_version,
    projectRoot: row.project_root,
    language: row.language,
    status: row.status,
    freshnessBasis: row.freshness_basis,
    freshnessValue: row.freshness_value,
    compileDbHash: row.compile_db_hash,
    indexedCommit: row.indexed_commit,
    // The files that differed from that commit, each with what it held. Null when the collection did not record them.
    uncommitted,
    // ⛔ SCOPE. Column first, `operations._session` as the fallback for graphs written by the new
    // importer before the columns existed — the same pattern as indexReady above. NULL stays NULL:
    // a collection that did not record its coverage has UNKNOWN coverage, and unknown must not be
    // resolvable to a number a consumer can compute a ratio from.
    filesProcessed: row.files_processed ?? sess.filesProcessed ?? null,
    filesInScope: row.files_in_scope ?? sess.filesTotal ?? null,
    filesEligible: row.files_eligible ?? sess.filesEligible ?? null,
    operations,
    collectedAt: row.collected_at,
    importedAt: row.imported_at,
    mode: row.mode ?? sess.mode ?? null,
    indexReady,
    indexWaitMs: row.index_wait_ms ?? sess.indexWaitMs ?? null,
    refsFound: row.refs_found ?? sess.refsFoundSymbols ?? null,
    refsNotFound: row.refs_not_found ?? sess.refsNotFoundSymbols ?? null,
    // ★ THE SPLIT. refsNotFound is the TOTAL and must never be read as "symbols
    // with no callers" — measured on echoes 2026-08-02, 833 of 833 not-found
    // results were `definition_only` and ZERO were clean absences. A "no
    // references" statistic that includes degraded results is not a floor, it is
    // a wrong number pointing the wrong way.
    refsDegraded: row.refs_degraded ?? sess.refsDegradedSymbols ?? null,
    refsCleanNotFound: row.refs_clean_not_found ?? sess.refsCleanNotFoundSymbols ?? null,
    // WHAT WAS NEVER ASKED. A coverage percentage is verified edges over total
    // edges, so a symbol we DECLINED to query (identifier column unlocatable, or a
    // hub whose reference set hit the cap) sits in the denominator and can never
    // reach the numerator. Without these two, the percentage reads as a rate when
    // it is a FLOOR, and "not asked" is indistinguishable from "asked, found
    // nothing" — different states, only one of which is evidence about the code.
    // The not-found population BY SYMBOL KIND — benign kinds (field, enum member,
    // namespace) vs kinds that should have callers. Emitted by the provider since it
    // was written; never carried past the importer until 2026-08-02.
    refsNotFoundByKind: sess.refsNotFoundByKind ?? null,
    positionGuessSkipped: sess.positionGuessSkipped ?? null,
    refsTruncatedSymbols: sess.refsTruncatedSymbols ?? null,
    positionGuesses: sess.positionGuesses ?? null,
  };
}
