// The publication state: one row that is committed with the graph, so that a reader can tell a finished build from a
// half-published one by comparing one number with the manifest. It lives in the database and not in a file beside it,
// because a file is a second event that can fail on its own.

// ⭐ ONE ROW, AND IT IS THE ONLY THING THE MANIFEST HAS TO AGREE WITH.
//
// Incremented inside the rebuild transaction, so it moves with the graph or not at all. The manifest
// is written after the commit and names the generation it read from the committed database; a reader
// that finds them different is looking at a half-published state and refuses.
//
// ⚠ `generation` starts at 1. A database with the table but generation 0 never completed a rebuild
// under this code, which is a different fact from a database with no table at all (legacy), and the
// two must not be collapsed.
// ⛔ THE AGGREGATES LIVE HERE, WITH THE GENERATION, BECAUSE THEY ARE PUBLISHED BY ITS COMMIT.
//
// The manifest keeps a copy of both counts and ten production call sites read it. I argued that was
// safe because every consumer sits behind an attestation gate. Reviewer disproved the premise by
// census: graph_status, the brief generator and packet-input read manifest counts with NO gate at
// all, so on a legacy or torn graph they print an unresolved count with nothing saying the graph it
// came from cannot be checked.
//
// ⇒ The manifest copy stays — it is what makes a static brief cheap — but it is a DENORMALISED COPY
// and no longer the authority. The authority is this row, written inside the same transaction as
// the rows it counts, so a reader holding one snapshot gets the generation and the aggregates as
// one fact rather than two that must be trusted to agree.
//
// ⚠ AND THE COUNT ITSELF WAS NEVER THE EXPENSE. I objected that a COUNT over 36,000 rows behind ten
// hot paths would be costly and never measured it; reviewer did: 0.0117 ms per prepared count. The
// real cost is opening the database and re-running trust classification, which is exactly what one
// committed aggregate row avoids.
const GRAPH_GENERATION_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS graph_generation (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    generation INTEGER NOT NULL,
    committed_at TEXT NOT NULL,
    unresolved_count INTEGER,
    trust_unresolved_count INTEGER
  );
`;

// ⚠ EXISTING GRAPHS HAVE THE TABLE WITHOUT THE COLUMNS. A graph published between the first
// generation commit and this one carries generation N and no aggregates; ADD COLUMN is the only
// in-place upgrade SQLite offers, and it must be idempotent because ensurePublicationTables runs on
// every open. NULL aggregates are then a THIRD state — attested, but with counts this row never
// recorded — and readers must not read NULL as zero.
const GENERATION_AGGREGATE_COLUMNS = ['unresolved_count', 'trust_unresolved_count'];

function ensureGenerationAggregateColumns(db) {
  let existing;
  try {
    existing = new Set(db.all('PRAGMA table_info(graph_generation)').map((r) => r.name));
  } catch {
    return;   // table not there yet; the CREATE above will include the columns
  }
  for (const col of GENERATION_AGGREGATE_COLUMNS) {
    if (existing.has(col)) continue;
    try { db.exec(`ALTER TABLE graph_generation ADD COLUMN ${col} INTEGER`); } catch { /* raced */ }
  }
}

export function ensurePublicationTables(db) {
  // Accepts both a raw better-sqlite3 Database and the wrapped db from db.js — both expose .exec.
  // An older version decided by this table which edited files a refresh could skip.
  db.exec('DROP TABLE IF EXISTS structural_fingerprints');
  db.exec(GRAPH_GENERATION_TABLE_SQL);
  ensureGenerationAggregateColumns(db);
}

/**
 * The generation a reader must compare against the manifest.
 * Returns null when the table does not exist (a LEGACY graph, built before this code) — which is a
 * different state from generation 0, and callers must keep them apart.
 */
export function readGraphGeneration(db) {
  try {
    const row = db.all('SELECT generation FROM graph_generation WHERE id = 1')[0];
    return row ? row.generation : 0;
  } catch {
    return null;
  }
}

// ⛔ FOUR STATES, AND COLLAPSING ANY TWO OF THEM GRANTS AUTHORITY SOMETHING HAS NOT EARNED.
//
//   attested             the database and the manifest name the same completed generation
//   legacy_unattested    no graph_generation table — built before it existed. We cannot check.
//   never_completed      the table exists at generation 0: created, but no rebuild ever committed
//   generation_mismatch  both known and DIFFERENT — the crash window between commit and manifest
//
// ⚠ `legacy_unattested` AND `never_completed` ARE NOT THE SAME FACT, however similar they look
// from a denial. Legacy means the question cannot be asked of this graph and a rebuild will fix it
// permanently. Generation 0 means the question WAS asked and the answer is that nothing has ever
// been published — an empty graph presenting as a real one. They need different words because they
// need different remedies, and a reader who is told the wrong one acts on it.
export const ATTESTATION = Object.freeze({
  ATTESTED: 'attested',
  LEGACY_UNATTESTED: 'legacy_unattested',
  NEVER_COMPLETED: 'never_completed',
  GENERATION_MISMATCH: 'generation_mismatch',
  // ⛔ THE COMPARISON COULD NOT BE MADE, WHICH IS NOT THE SAME AS THE TWO SIDES DISAGREEING.
  // loadManifest degrades a corrupt or missing manifest to defaults, and defaultManifest() carries
  // no `generation`. So both arrived here as manifestGeneration=null against a healthy database and
  // were reported as GENERATION_MISMATCH — telling a reader "a rebuild committed and its manifest
  // never landed" when for a corrupt manifest the rebuild committed AND its manifest landed, and
  // for an absent one nothing is known about any crash window at all.
  //
  // Reproduced on a copy of the real graph before this was written: intact -> attested/null,
  // corrupt -> generation_mismatch, missing -> generation_mismatch. The intact control is what
  // makes those two evidence rather than a reading of the code.
  MANIFEST_UNUSABLE: 'manifest_unusable',
  // ⛔ THE GENERATION ATTESTS WHICH GRAPH, NOT WHAT WAS COPIED OUT OF IT.
  // The manifest holds a denormalised copy of two aggregates the database owns, and ten call sites
  // read that copy. It was tempting to reason: generations agree, therefore the manifest describes
  // this graph, therefore its counts are this graph's counts. The first step is sound; the last does
  // not follow. Reviewer executed the gap and I reproduced it — generations matching at 1, DB
  // aggregate 2/2, manifest tampered to 9/9:
  //
  //     graph_status : generationState=attested | dirtyEdgeCount=9 | dbUnresolvedCount=2
  //     graph_health : attestation=attested
  //
  // Two contradictory numbers printed side by side under the word attested. A test compared them by
  // hand and passed; nothing in production performed the comparison. Tested is not implemented.
  AGGREGATE_MISMATCH: 'aggregate_mismatch',
  // Attested generation, but the publishing run recorded no aggregates — a graph published between
  // the generation commit and the aggregate columns. NOT zero, and not a mismatch: the comparison
  // has no second operand. Unknown fails closed like every other clause here.
  AGGREGATES_UNRECORDED: 'aggregates_unrecorded',
});

/**
 * Compare what the database committed against what the manifest claims.
 *
 * ⛔ EVERY UNKNOWN FAILS CLOSED UNDER ITS OWN WORDING. A missing table is not reported as a
 * mismatch, and a mismatch is not reported as legacy: both deny, but only one of them knows why,
 * and the remedy differs. This is the whole comparison the unit collapses to — one integer against
 * one integer — so it must not quietly widen into a guess.
 *
 * @param {number|null|undefined} dbGeneration        from readGraphGeneration (null = no table)
 * @param {number|null|undefined} manifestGeneration  the manifest's own claim
 * @param {boolean} manifestUsable  false when loadManifest could not read it (corrupt/missing).
 *                  Defaults TRUE, because every existing caller that passes a real manifest is
 *                  telling the truth by omission; a caller that KNOWS the read failed must say so.
 */
export function classifyAttestation({ dbGeneration, manifestGeneration, manifestUsable = true } = {}) {
  // Legacy first: with no table there is nothing to compare against, whatever the manifest is
  // doing, and one rebuild fixes both halves.
  if (dbGeneration === null || dbGeneration === undefined) return ATTESTATION.LEGACY_UNATTESTED;
  // Then: could we read the other side at all? A missing comparison is not a failed comparison.
  if (manifestUsable === false) return ATTESTATION.MANIFEST_UNUSABLE;
  if (!Number.isInteger(dbGeneration)) return ATTESTATION.GENERATION_MISMATCH;
  if (dbGeneration === 0) return ATTESTATION.NEVER_COMPLETED;
  // A manifest with no generation against a database that HAS one is a mismatch, not legacy: the
  // database is past the upgrade and the manifest is behind it, which is precisely the crash window.
  if (manifestGeneration !== dbGeneration) return ATTESTATION.GENERATION_MISMATCH;
  return ATTESTATION.ATTESTED;
}

/** Caller is responsible for running this INSIDE the rebuild transaction. */
export function bumpGraphGeneration(db, { unresolvedCount = null, trustUnresolvedCount = null } = {}) {
  ensurePublicationTables(db);
  const current = readGraphGeneration(db) ?? 0;
  const next = current + 1;
  db.run(
    `INSERT INTO graph_generation (id, generation, committed_at, unresolved_count, trust_unresolved_count)
     VALUES (1, $g, $t, $u, $tu)
     ON CONFLICT(id) DO UPDATE SET generation = $g, committed_at = $t,
       unresolved_count = $u, trust_unresolved_count = $tu`,
    {
      g: next,
      t: new Date().toISOString(),
      u: Number.isInteger(unresolvedCount) ? unresolvedCount : null,
      tu: Number.isInteger(trustUnresolvedCount) ? trustUnresolvedCount : null,
    },
  );
  return next;
}

/**
 * The generation AND the aggregates it published, from one read.
 *
 * ⛔ THREE STATES IN ONE RETURN, AND NONE OF THEM IS ZERO BY DEFAULT.
 *   null                              no table — a legacy graph
 *   { generation, counts: null }      attested, but published before the aggregates existed
 *   { generation, counts: {...} }     attested with counts committed alongside the rows
 *
 * A NULL aggregate is not zero. A graph published between the first generation commit and the
 * column addition carries a real generation and no counts, and reporting that as "0 unresolved"
 * would be a fabricated measurement — the exact shape of every fail-open default this unit removes.
 */
export function readGraphPublication(db) {
  // ⛔ THE GENERATION IS READ WITHOUT THE NEW COLUMNS, AND THIS IS NOT A STYLE CHOICE.
  // My first version selected all three in one statement. On any graph published BEFORE the
  // aggregate columns existed that statement throws "no such column", the catch returns null, and
  // an ATTESTED graph is reported as LEGACY — authority withdrawn from a graph that had earned it,
  // by a schema addition. Measured on this repository's live graph: generation 6, attested, and my
  // change made it read legacy_unattested until its next rebuild.
  //
  // Every test I had written created a fresh database with the new columns, so all of them passed.
  // The only thing that caught it was running against the real graph, which is the substrate the
  // tests cannot stand in for.
  let row;
  try {
    row = db.all('SELECT generation FROM graph_generation WHERE id = 1')[0];
  } catch {
    return null;   // no table = legacy
  }
  if (!row) return { generation: 0, counts: null };

  // The aggregates are a SEPARATE, OPTIONAL read. A graph published between the generation commit
  // and the column addition is attested with no counts — the third state, and it must survive.
  let agg = null;
  try {
    agg = db.all(
      'SELECT unresolved_count, trust_unresolved_count FROM graph_generation WHERE id = 1',
    )[0] ?? null;
  } catch {
    agg = null;   // columns not present on this graph yet
  }
  const hasCounts = agg !== null
    && Number.isInteger(agg.unresolved_count)
    && Number.isInteger(agg.trust_unresolved_count);
  return {
    generation: row.generation,
    counts: hasCounts
      ? { unresolved: agg.unresolved_count, trustUnresolved: agg.trust_unresolved_count }
      : null,
  };
}
