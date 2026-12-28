// The line that says how far a list of callers can be trusted: which language server confirmed links in it and for which
// commit, or that only the index's names tie them together. The viewer's diff overlay (explain_diff.js) shows it.
// A confirmed link never reads as equal to one tied by name, and a stale collection says that it is stale.

import { uncommittedMentionClause } from './verbs/read_freshness.js';
import { getLatestCollection } from '../code-intel/query.js';
import { getHeadCommit } from '../freshness/git.js';
import { computeCoverage } from '../code-intel/coverage.js';
import { prepareCompileDb } from '../code-intel/compile-db.js';
// Language normalisation comes from the backend REGISTRY, never a parallel alias list here.
import { backendNameFor } from '../code-intel/provenance.js';

const LSP_PROVENANCE = 'LSP_VERIFIED';

// True if any edge in the result is clangd ground truth.
export function hasLspVerifiedEdge(edges = []) {
  return edges.some((e) => e?.provenance === LSP_PROVENANCE);
}

// Count of clangd ground-truth edges in the result (the "N callers" the
// banner can honestly attribute to clangd).
export function lspVerifiedEdgeCount(edges = []) {
  return edges.reduce((n, e) => (e?.provenance === LSP_PROVENANCE ? n + 1 : n), 0);
}

// Derive the backend LANGUAGE from a verified edge's extractor tag
// (`cpp-clangd#…`, `ts-langserver#…`, `pyright#…`). Audit finding #11: the
// banner used to always prefer the cpp collection, so a TS/Python verified edge
// was attributed to clangd's compile-db hash + coverage. Returns null when no
// verified edge / unknown tag (caller falls back to the latest collection).
/**
 * Which backend produced this collection's evidence?
 *
 * ⚠ A COMPILE DB IS EVIDENCE, NOT AN ASSUMPTION. The original wrote `|| 'cpp'`, asserting a C++
 * toolchain for ANY collection with no recorded language. Only C++ HAS a compile DB, so a recorded
 * compileDbHash genuinely identifies the backend — unknown stays unknown, evidenced stays evidenced.
 *
 * ⛔ CORRECTION TO MY OWN STORY: I first wrote that a test caught me removing this clause. IT DID
 * NOT. The failure I was chasing came from the branch that ignored the derived `backend` and wrote
 * clangd literally; the fixture there records `language: 'cpp'` and never exercises this clause. I
 * attributed a failure to my nearest edit rather than its cause. A SURVIVING MUTANT caught it —
 * deleting the clause broke nothing, proving in one step that the story was false and the code
 * unguarded.
 *
 * ⭐ Extracted so it can be RUN rather than inferred from a banner string. It was inline, which is
 * precisely why it shipped untested: a decision buried in a template literal can only be checked
 * through the text it renders.
 *
 * @param {{language?: string, compileDbHash?: string}|null} collection
 * @param {string|null} verifiedLang language derived from a verified edge's extractor tag
 * @returns {string} a registry provider name, or 'unknown-provider'
 */
export function backendForCollection(collection, verifiedLang = null) {
  const lang = collection?.language || verifiedLang
    || (collection?.compileDbHash ? 'cpp' : null);
  return lang ? backendNameFor(lang) : 'unknown-provider';
}

export function verifiedEdgeLanguage(edges = []) {
  const v = edges.find((e) => e?.provenance === LSP_PROVENANCE);
  const ex = String(v?.extractor || '').toLowerCase();
  if (!ex) return null;
  if (ex.startsWith('cpp-clangd') || ex.startsWith('clangd')) return 'cpp';
  if (ex.startsWith('ts-langserver') || ex.startsWith('typescript')) return 'typescript';
  if (ex.startsWith('pyright') || ex.startsWith('python')) return 'python';
  return null;
}

// Short hash for display. The clangd extractor tags edges `cpp-clangd#<dbhash8>`
// and the collection row carries the full compile_db_hash; we show 8 chars.
function hash8(value) {
  if (!value) return '????????';
  return String(value).slice(0, 8);
}

// Coarse relative-time string ("just now", "5m ago", "3h ago", "2d ago").
// Coarser than a raw ISO date and good enough for a freshness signal.
function relativeTime(iso) {
  if (!iso) return 'unknown time';
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return 'unknown time';
  const secs = Math.max(0, Math.floor((Date.now() - then.getTime()) / 1000));
  if (secs < 45) return 'just now';
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// The heuristic-trust caveat. Identical wording everywhere so the
// callers/impact/callees/neighbors footers can't drift. ONE line.
//
// ⛔ IT USED TO NAME ONLY THE UNDERCOUNT, AND THE OVERCOUNT IS THE LARGER ERROR HERE.
//
// "may undercount C++ virtual/cross-TU dispatch" is true, and a reader takes from it that the list
// is at least a SUBSET of the truth — safe to act on, merely incomplete. Measured on this repo:
//
//     graph_callers("has")        100 callers, essentially all of them `Map.has()` / `Set.has()`
//     graph_callers("writeFile")   70 callers, resolved onto a symbol declared in a TEST file
//
// Tree-sitter resolves a call by NAME. Every `x.has(y)` in the corpus was attributed to whichever
// node happened to be labelled `has`. So the list is not a subset of the truth; on a common name it
// is mostly not the truth at all.
//
// ⇒ THE DIRECTION OF AN ERROR IS PART OF THE ERROR. A caveat that names the safe direction while
// the dangerous one dominates is worse than no caveat: it tells the reader which way to lean, and
// the lean is wrong. Someone reading "may undercount" before a deletion concludes the danger is a
// caller they cannot see, when the live danger is that most of what they CAN see is a name
// collision.
//
// ⚠ Both directions now, shortest form that keeps them distinguishable. This line prints on every
// caller answer in the product, so it is paid for constantly and cannot grow.
export const HEURISTIC_TRUST_LINE =
  'TRUST: heuristic only (tree-sitter) — resolves calls BY NAME, so a common name '
  + '(has, get, writeFile) OVERCOUNTS with unrelated same-named calls, and C++ virtual/cross-TU '
  + 'dispatch UNDERCOUNTS; run apg code-intel collect for compiler-resolved evidence, or verify with rg';

// ⛔ THE SAME DISCLOSURE FOR THE RESULTS PATH — a SECOND constant, deliberately.
//
// `ABSENCE_TRUST_UNAVAILABLE` says "do not read this as evidence of no callers", which is wrong on a
// result that DID return edges. Reusing it would put absence wording on a non-empty answer, so the
// preregistration allowed a second constant provided the reason was stated. This is the reason.
//
// Measured 2026-09-02 with buildTrustLine induced to throw: graph_callers returned
// `EDGE use_helper→src::shapes::helper …` with NO trust statement at all. The banner is what carries
// the FLOOR — that the set is heuristic and not exhaustive — so losing it silently lets a partial
// caller list read as COMPLETE.
export const RESULTS_TRUST_UNAVAILABLE =
  'TRUST: UNAVAILABLE — the trust banner for this result could not be built, so its provenance and'
  + ' completeness are unknown. Treat this set as a FLOOR, not an exhaustive list; confirm with'
  + ' code_intel_references or rg before any delete or rename.';

// Build the single trust line for a result.
//   edges    — the mapped result edges (carry .provenance).
//   db       — open graph db (for getLatestCollection).
//   repoRoot — repo root (for HEAD comparison).
// Returns a string (no leading newline) the verb can append on its own line.
export async function buildTrustLine(opts = {}) {
  const line = await buildTrustLineBody(opts);
  // ⛔ ONE APPEND POINT, ON PURPOSE. buildTrustLineBody has several returns (heuristic, lsp-partial
  // twice, verified), and appending at each would let the next branch added miss it silently — the
  // shape that leaves a disclosure reaching some results and not others. Wrapping makes the bad
  // state unconstructible instead of merely unlikely.
  //
  // ⚠ Relevance-gated, not existence-gated: see uncommittedMentionClause for why appending the
  // ABSENCE clause here would fire on every result of an actively-edited repo and become decoration.
  const mention = opts.freshness && opts.symbol
    ? uncommittedMentionClause(opts.freshness, opts.symbol, opts.repoRoot)
    : '';
  return mention ? `${line}\n${mention}` : line;
}

async function buildTrustLineBody({ edges = [], db, repoRoot, truncated = false, file = null }) {
  if (!hasLspVerifiedEdge(edges)) {
    return HEURISTIC_TRUST_LINE;
  }

  // We have verified evidence — name the collection that produced it. Select by
  // the verified edge's OWN language (#11) so a TS/Python banner doesn't cite the
  // cpp compile-db hash/coverage; fall back to cpp, then any latest.
  const verifiedLang = verifiedEdgeLanguage(edges);
  let collection = null;
  try {
    collection = (verifiedLang ? getLatestCollection(db, { language: verifiedLang }) : null)
      ?? getLatestCollection(db, { language: 'cpp' })
      ?? getLatestCollection(db);
  } catch { /* defensive — fall back to a generic verified line below */ }

  const when = relativeTime(collection?.collectedAt);
  const verifiedCount = lspVerifiedEdgeCount(edges);

  // L11: name the backend that ACTUALLY produced the evidence. Every banner
  // hardcoded "clangd" and a "compile-db <hash>" tag, so a pyright- or
  // tsserver-verified result claimed a C++ toolchain and printed
  // `compile-db ????????` (hash8 of an absent hash). Small, but it is a false
  // statement on the trust surface, and the compile DB is a C++-only concept.
  // ⛔ THIS WAS A PARALLEL NAME LIST, 540 LINES BELOW THIS FILE'S OWN RULE: "Language normalisation
  // comes from the backend REGISTRY, never a parallel alias list here." Normalisation was derived.
  // The NAMES were not — and the list said `tsserver`, a string that appears NOWHERE else in the
  // codebase while the registry says `ts-langserver`. One backend, two names, and the banner used
  // the one nothing else knows.
  //
  // ⚠ THE DEFAULT WAS ALSO WRONG IN THE UNSAFE DIRECTION: `|| 'cpp'` meant a collection with no
  // recorded language asserted a C++ toolchain on a TRUST banner. An unknown backend now says so.
  // ⚠ AND A COMPILE DB IS EVIDENCE, NOT AN ASSUMPTION. The original wrote `|| 'cpp'`, asserting a
  // C++ toolchain for any collection with no recorded language. My first correction dropped that
  // default entirely, which threw away a real signal along with the unfounded one: only C++ HAS a
  // compile DB, so a recorded compileDbHash genuinely identifies the backend. Unknown stays unknown;
  // evidenced stays evidenced. The reasoning lives with the function — see backendForCollection.
  //
  // ⛔ THIS USED TO SAY "and a test caught it". It did not, and the header of that function says so
  // in as many words — a SURVIVING MUTANT caught it, because nothing exercised the clause. Two
  // accounts of the same event stood in one file, both in the present tense, and only one was true.
  // A file that contradicts itself about its own evidence is worse than one that says nothing.
  const backend = backendForCollection(collection, verifiedLang);
  // Only C++ has a compile DB, so the tag is gated on the C++ PROVIDER rather than on a literal.
  const provenanceTag = (backend === backendNameFor('cpp') && collection?.compileDbHash)
    ? `compile-db ${hash8(collection.compileDbHash)}`
    : `${backend} collection`;
  const dbHash = provenanceTag;

  // FALSE-EXHAUSTIVE GUARD (2026-06-02): index-ready attests only that clangd's
  // background index went idle — NOT that the compile DB covers every TU. On a
  // foreign (Linux/WSL) or unexpanded-unity DB the index is silently PARTIAL, so
  // an "index-ready, N callers" banner would falsely license "safe to delete".
  // Gate the same way code_intel_references/hierarchy do; degrade to lsp-partial
  // with the foreign/unity remedy. Best-effort — coverage failure never blocks.
  // Only an actually FOREIGN or UNITY compile DB downgrades a pre-collected
  // lsp-verified banner. A DB that is merely absent at query time (coverage
  // complete:false with reason "no compile DB") must NOT downgrade — these edges
  // were clangd ground truth at collection time, and the STALE check below
  // already handles drift. So gate on the foreign/unity flags, not bare complete.
  // `partial` is the generic "intrinsically incomplete" flag (foreign/unity C++,
  // no-tsconfig TS, or any Python collection). It is FALSE for a C++ DB merely
  // absent at query time, so pre-collected ground-truth edges aren't downgraded.
  //
  // M5 (2026-07-27): `file` is now threaded in. Without it this computed
  // repo-wide coverage while code_intel_references computed FILE-AWARE coverage,
  // so the same symbol could get `exhaustive:false, partial_compile_db_coverage`
  // from one verb and the exhaustive-licensing banner from another. Our own
  // instructions tell agents the structured flag wins "when they could disagree"
  // — but an agent reading graph_callers never sees the flag. Two trust surfaces
  // contradicting each other is the worst possible failure for a tool whose
  // product IS its honesty, so the file-level verdict now downgrades the banner
  // too: if the queried symbol's own TU has no compile command, the collected
  // edges for it came from an index that could not compile it.
  // ⛔ MIXEDNESS IS COMPUTED BEFORE THE COVERAGE BRANCH, BECAUSE THAT BRANCH RETURNS. It used to be
  // derived below, so the coverage-incomplete path answered "caller set is a FLOOR" without ever
  // asking whether the set was mixed — and the repaired mixed branch further down was unreachable
  // for every caller on an incompletely covered index. Python takes that path by construction.
  const totalEdges = Array.isArray(edges) ? edges.length : 0;
  const allVerified = totalEdges > 0 && verifiedCount === totalEdges;

  let coverageIncomplete = false;
  let coverageReason = '';
  let coverageKind = '';
  try {
    const cov = computeCoverage({ language: collection?.language || 'cpp', projectRoot: repoRoot, file: file || null });
    if (cov && (cov.partial === true || cov.fileUncovered === true)) {
      coverageIncomplete = true;
      coverageReason = cov.reason || '';
      coverageKind = cov.kind || '';
    }
  } catch { /* defensive — treat as complete */ }
  if (coverageIncomplete && !allVerified) {
    // ⛔ INCOMPLETE COVERAGE AND A MIXED SET ARE TWO DIFFERENT DOUBTS, AND ONLY ONE IS A FLOOR.
    // Incomplete coverage means callers may be MISSING. A heuristic edge means a listed caller may
    // not be one, because name resolution matches unrelated same-named calls. Together the set is
    // bounded in neither direction, so calling it a lower bound is false in the direction that
    // licenses action.
    //
    // ⚠ AND THE COVERAGE REASON IS NOT EMBEDDED VERBATIM HERE. `pythonCoverage` ends its reason with
    // "Treat the caller set as a FLOOR" — correct advice for a compiler-resolved set, and the same
    // false promise for this one. Quoting it would reintroduce the claim this sentence withdraws, so
    // the KIND is named instead and the full note stays available from the code-intel verbs that
    // report coverage in their own right.
    const heur = totalEdges - verifiedCount;
    return `TRUST: lsp-partial (index coverage incomplete AND the result mixes ${verifiedCount} verified + ${heur} heuristic edge${heur === 1 ? '' : 's'} — `
      + `callers may be MISSING because the index is incomplete, and listed ones may not be callers at all because heuristic edges resolve BY NAME, `
      + `so this set bounds the real callers in NEITHER direction; verify with code_intel_references / rg before any "no callers" / delete) `
      + `[${dbHash}; coverage incomplete: ${coverageKind || 'unknown kind'}]`;
  }
  if (coverageIncomplete) {
    // All edges compiler-resolved: every one is a real caller and only completeness is open, which
    // is exactly what FLOOR means. The coverage reason is quoted in full here because its advice is
    // correct for this population.
    return `TRUST: lsp-partial (index coverage incomplete — caller set is a FLOOR, verify with code_intel_references / rg before any "no callers" / delete) `
      + `[${verifiedCount} verified caller${verifiedCount === 1 ? '' : 's'}, ${dbHash}; ${coverageReason}]`;
  }

  // FIX A/B — readiness-gated honesty. references are only trustworthy-as-
  // exhaustive when clangd's background index was idle before they ran. When a
  // collection explicitly recorded indexReady===false, the verified set is a
  // FLOOR, not a ceiling — say lsp-partial and tell the agent to re-collect,
  // rather than implying the N callers are complete. indexReady===true earns
  // the "index-ready, N callers" attestation; null/unknown (older collections,
  // or BOUNDED mode which never claims exhaustive) keeps the prior
  // compile-db/collected wording (still honest — names provenance + freshness,
  // makes no completeness claim).
  if (collection && collection.indexReady === false) {
    const notFound = Number(collection.refsNotFound) || 0;
    const undercount = notFound > 0
      ? ` — ${notFound} symbol(s) unresolved`
      : '';
    return `TRUST: lsp-partial (${backend} index NOT ready${undercount} — may undercount; re-collect) `
      + `[${verifiedCount} verified caller${verifiedCount === 1 ? '' : 's'}, ${dbHash}]`;
  }

  // Audit 2026-06-12 B4: the "index-ready, N callers" wording is the one banner
  // that licenses "safe to delete / dead code" (server-instructions). It must NOT
  // fire when the result MIXES verified + heuristic edges — a heuristic caller in
  // the set means clangd did not verify the whole caller set for this symbol, so
  // it's a FLOOR, not an exhaustive ceiling. Only an all-LSP_VERIFIED result over
  // an index-ready collection earns the exhaustive attestation.

  // P0-5 (2026-07-26): staleness must be decided BEFORE the wording is chosen.
  // It used to be appended as " — STALE, re-collect" AFTER the
  // "index-ready, N callers" attestation had already been emitted — the one
  // banner our server-instructions say licenses "safe to delete". Project S
  // ran against a collection 5 weeks / 100+ commits behind HEAD and still saw
  // the exhaustive wording. A stale collection can never license exhaustiveness.
  // ⛔ AN UNKNOWN CURRENCY IS NOT A CURRENT ONE — three states, not two.
  //
  // This was `let stale = false;` with an empty catch, and the probe does not even need to throw:
  // `getHeadCommit(...).catch(() => null)` swallows the failure itself, so an unreadable HEAD left
  // `stale` FALSE, no downgrade branch fired, and the collection earned `lsp-verified … index-ready,
  // N callers` — the wording the server-instructions say licenses "safe to delete" — over a
  // collection nobody could show was current.
  //
  // ⚠ THE RULE WAS ALREADY IN THIS FUNCTION, forty lines down, applied to the OTHER unknown:
  // "A missing measurement is not a good measurement — treating absent telemetry as '0% unresolved'
  // would grant the exhaustive banner on exactly the collections we know least about." Identical
  // case, opposite handling, and the staleness half was silent about it.
  // ⛔ ONE VALUE, THREE STATES, AND IT CARRIES ITS OWN CAUSE.
  //
  // This was a BOOLEAN set from two places with ONE hard-coded sentence behind it, and the sentence
  // was false for one of them: a compile-DB change rendered "indexed <sha>, HEAD has moved" while
  // HEAD was that sha. Reproduced — it printed the commit and claimed it moved, in one line.
  //
  // A boolean cannot distinguish `checked, current` / `checked, out of date` / `COULD NOT CHECK`, so
  // every probe site was forced to encode the third as one of the first two, and each site argued
  // its own answer. That is not two judgement calls in tension; it is one missing state producing
  // two. The grant now lives in ONE renderer and the probes only report what they saw.
  //
  // ⚠ THE TELL, worth keeping: the old comment at the compile-DB probe defended "a probe failure
  // must not FABRICATE staleness" — an argument about what is TRUE, when the decision is about what
  // is LICENSED. It was RIGHT about the truth question, because the only available encoding did
  // assert "HEAD has moved". Carrying a cause removes the trade: `unknown` declines to certify
  // without asserting anything false.
  //
  // ⇒ Whenever a guard's comment defends what is true rather than what the value grants, suspect a
  // collapsed state.
  let currency = { state: 'current', cause: null };
  if (collection) {
    try {
      const head = await getHeadCommit(repoRoot).catch(() => null);
      // The unknowns differ in their CAUSE — the subject (no commit recorded) versus the apparatus
      // (HEAD unreadable) — and not in what they grant. For a trust banner both mean "cannot certify".
      if (!head) currency = { state: 'unknown', cause: 'HEAD could not be read' };
      else if (!collection.indexedCommit) {
        currency = { state: 'unknown', cause: 'the collection recorded no commit to compare against' };
      } else if (head !== collection.indexedCommit) {
        currency = {
          state: 'stale',
          cause: `indexed ${String(collection.indexedCommit).slice(0, 7)}, HEAD has moved`,
        };
      }
    } catch { currency = { state: 'unknown', cause: 'the HEAD probe failed' }; }
    // M4 (2026-07-27): this used to compare collection.compileDbHash against
    // collection.freshnessValue — but the provider writes BOTH from the same
    // variable (cpp-clangd.js), so the condition could never be true and the
    // documented "or the compile DB changed" staleness signal never fired once.
    // Compare against the compile DB as it exists NOW: a rebuilt/re-configured
    // DB means the collected evidence describes a different index.
    if (collection.freshnessBasis === 'compile_db_hash' && collection.compileDbHash) {
      // ⚠ ESCALATE ONLY. A `stale` or `unknown` verdict already reached above must never be walked
      // back to `current` by a second probe that happens to agree — the first finding stands.
      if (currency.state === 'current') {
        try {
          const prep = prepareCompileDb({ projectRoot: repoRoot });
          if (prep?.found && prep.dbHash && prep.dbHash !== collection.compileDbHash) {
            currency = { state: 'stale', cause: 'the compile DB has changed since it was collected' };
          }
        } catch {
          currency = { state: 'unknown', cause: 'the compile DB could not be probed' };
        }
      }
    }
  } else {
    // A verified edge with no collection row to vouch for it — the agent should re-collect rather
    // than trust an orphan edge.
    currency = { state: 'stale', cause: 'no collection row vouches for these edges' };
  }

  // P0-3: a collection that left a large share of symbols unresolved did not
  // index the repo completely, so its verified set is a floor regardless of the
  // indexReady bit. project_s: 2274 unresolved of 8917 (25%).
  // M4: `refsFound`/`refsNotFound` are NULL on any pre-telemetry collection. A
  // missing measurement is not a good measurement — treating absent telemetry as
  // "0% unresolved" would grant the exhaustive banner on exactly the collections
  // we know least about, which is the same "unknown treated as proven" pattern
  // the fail-closed work removed elsewhere.
  const refsFound = Number(collection?.refsFound);
  const refsNotFound = Number(collection?.refsNotFound);
  const haveTelemetry = Number.isFinite(refsFound) && Number.isFinite(refsNotFound)
    && (refsFound + refsNotFound) > 0;
  const refsTotal = haveTelemetry ? refsFound + refsNotFound : 0;
  const unresolvedRatio = haveTelemetry ? refsNotFound / refsTotal : 0;
  const heavilyUnresolved = haveTelemetry && unresolvedRatio >= 0.1;
  const telemetryMissing = !haveTelemetry;

  let line;
  // ⭐ ONE RENDERER FOR THE WHOLE CURRENCY QUESTION. `stale` and `unknown` grant the same thing — a
  // FLOOR — and differ only in the sentence they can honestly say. Splitting them into two branches
  // is what let one of them drift into asserting a cause it had not established.
  if (collection && collection.indexReady === true && allVerified && currency.state !== 'current') {
    const verdict = currency.state === 'stale'
      ? 'the collection is STALE'
      : 'whether the collection is still current could NOT be established';
    line = `TRUST: lsp-partial (${backend} verified ${verifiedCount} caller${verifiedCount === 1 ? '' : 's'}, but ${verdict} — `
      + `${currency.cause}. The set is a FLOOR, not exhaustive; `
      + `run apg code-intel collect again, or verify with rg before any "no callers" / delete) [${dbHash}, collected ${when}]`;
    return line;
  }
  if (collection && collection.indexReady === true && allVerified && heavilyUnresolved) {
    line = `TRUST: lsp-partial (${backend} verified ${verifiedCount} caller${verifiedCount === 1 ? '' : 's'}, but the collection left `
      + `${refsNotFound} of ${refsTotal} symbols (${Math.round(unresolvedRatio * 100)}%) unresolved — the index is incomplete, so this `
      + `is a FLOOR, not exhaustive; verify with rg before any "no callers" / delete) [${dbHash}, collected ${when}]`;
    return line;
  }
  // The caller edges were capped by the SQL fetch, so rows beyond the cap were
  // never seen. "N callers" would name a floor while reading as a census — the
  // same false-exhaustive shape the evidence contract already refuses.
  if (collection && collection.indexReady === true && allVerified && truncated) {
    return `TRUST: lsp-partial (${backend} verified ${verifiedCount} caller${verifiedCount === 1 ? '' : 's'}, but the edge fetch hit its cap `
      + `— more callers exist that were never retrieved, so this is a FLOOR, not a complete set. Narrow with file=, or use `
      + `code_intel_references for a per-symbol census) [${dbHash}, collected ${when}]`;
  }
  // Placed beside the telemetry branch on purpose: the two answer the same question about different
  // unknowns, and keeping them adjacent is what stops one of them drifting back to a silent default.
  if (collection && collection.indexReady === true && allVerified && telemetryMissing) {
    // No resolution telemetry recorded, so we cannot show the index actually
    // resolved what it saw. Name the provenance without licensing exhaustiveness.
    line = `TRUST: lsp-partial (${backend} verified ${verifiedCount} caller${verifiedCount === 1 ? '' : 's'}, but this collection recorded no resolution telemetry, so completeness is unproven — treat as a FLOOR and verify before any "no callers" / delete) [${dbHash}, collected ${when}]`;
    return line;
  }
  if (collection && collection.indexReady === true && allVerified) {
    line = `TRUST: lsp-verified (${backend}, index-ready, ${verifiedCount} caller${verifiedCount === 1 ? '' : 's'}, ${dbHash}, collected ${when})`;
  } else if (collection && collection.indexReady === true) {
    // ⛔ A MIXED SET IS NOT A FLOOR, AND THIS LINE SAID IT WAS. A floor is a LOWER BOUND: it promises
    // the real answer is at least this. That holds for the all-verified branches above — every edge
    // came from a compiler, so every one is a real caller and only completeness is open. It does not
    // hold here: the heuristic edges resolve BY NAME, so the set can contain calls to unrelated
    // same-named symbols and may be too LARGE as well as too small. It bounds the real callers in
    // neither direction.
    //
    // ⚠ The CONFIDENCE footer was corrected to say the caller total is unknown, and this banner one
    // row above kept asserting the floor — the two lines contradicted each other about the same set.
    // Fixing one consumer and leaving the other is moving the error, not removing it.
    const heur = totalEdges - verifiedCount;
    line = `TRUST: lsp-partial (${backend} index-ready but result mixes ${verifiedCount} verified + ${heur} heuristic edge${heur === 1 ? '' : 's'} — `
      + `the ${verifiedCount} verified ${verifiedCount === 1 ? 'is a real caller' : 'are real callers'}, but the ${heur} heuristic `
      + `${heur === 1 ? 'one is resolved' : 'ones are resolved'} BY NAME and can include unrelated same-named calls, so this set bounds the real callers in NEITHER direction; `
      + `verify with code_intel_references / rg before any "no callers" / delete) `
      + `[${dbHash}]`;
  } else {
    // null/unknown indexReady: name provenance + freshness, make NO completeness
    // claim (honest for a mixed set — it isn't licensing "exhaustive").
    // ⛔ THIS BRANCH IGNORED THE DERIVED `backend` AND WROTE clangd LITERALLY, three lines below
    // two siblings that use it. The same file, the same function, one branch out of step.
    line = `TRUST: lsp-verified (${backend}, ${dbHash}, collected ${when})`;
  }

  // `stale` was computed above, before the wording was chosen (P0-5), so an
  // exhaustive-licensing banner can never be emitted for a stale collection.
  // The remaining (already non-exhaustive) wordings still carry the marker.

  // The same tri-state, so the suffix cannot claim staleness the probes never established.
  if (currency.state === 'stale') line += ' — STALE, re-collect';
  else if (currency.state === 'unknown') line += ' — CURRENCY UNKNOWN, re-collect';
  return line;
}
