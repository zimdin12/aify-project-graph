// Plan #6: bounded agent-facing code-intel verbs.
// Each verb drives the live LspClient session directly — no collect/import
// round-trip. Returns bounded JSON for atomic C++ questions during editing.
//
// Reference parity: matches agent-code-intel's `agent_code_intel` action set
// (diagnostics, references, definitions, hover, symbols). APG-owned, drives
// clangd through the existing wrapper resolution chain.

import { rangeFromLsp } from '../../code-intel/lsp-records.js';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { getLiveSession } from '../../code-intel/live.js';
import { computeCoverage, coverageCause } from '../../code-intel/coverage.js';
import { liveProvenanceFor } from '../../code-intel/provenance.js';
import { shapeScanAppliesTo } from '../../code-intel/shape-detectors.js';
import { liveLanguageFor, unmappedFileMessage } from '../../code-intel/backends.js';
import { toRepoRelative, uriToRepoRelativeSafe } from '../../ingest/code-intel/paths.js';
import { selectCppPrewarmFiles } from '../../code-intel/prewarm/cpp.js';
import { openExistingDb } from '../../storage/db.js';
import { applyEvidenceContract, negotiateEvidenceContract, DEFAULT_EVIDENCE_CONTRACT_VERSION } from '../evidence-contract-negotiation.js';
import { classifyCause, pinsStickyDegraded } from '../cause-classification.js';
import { createHash } from 'node:crypto';

const HINTS = {
  language_unsupported: 'no live LSP session registered for this language; supported: cpp, typescript/javascript, python',
  language_server_missing: 'install the language server (e.g. clangd) and ensure it is on PATH; run `apg code-intel doctor` for details',
  internal_error: 'see message'
};

function errorResponse(code, message) {
  return { status: 'error', errors: [{ code, message, hint: HINTS[code] || '' }] };
}

function emptyFreshnessCounts() {
  return { fresh: 0, stale: 0, timeout: 0, unknown: 0 };
}

function latencyMs(startedAt) {
  return Math.max(0, Date.now() - startedAt);
}

function freshnessCounts(values) {
  const counts = emptyFreshnessCounts();
  for (const value of values) {
    if (Object.hasOwn(counts, value)) counts[value] += 1;
    else counts.unknown += 1;
  }
  return counts;
}

// L1: clangd now runs with --background-index ON (see live.js cppSpawnFor),
// so a cold session warms the index in the background; the first call can
// still return empty diagnostics while indexing catches up. Reference parity
// (agent-code-intel bumped its TS wait 1000→3000 and uses one longer cold
// warm-up): generous bounded waits, not a hardcoded 250ms.
const DEFAULT_DIAGNOSTICS_WAIT_MS = 3000;
const DEFAULT_WARMUP_MS = 80;
const COLD_WARMUP_MS = 1500;

// Plan #11 Fix 1: 'unknown' is the default freshness when clangd emits no
// $/progress — it does NOT mean the answer is worthless; an empty result
// under 'unknown' is a genuine negative. Only explicit 'stale'/'timeout'
// means the server could not produce a current answer. Reference parity:
// agent-code-intel keys "no value" off a bounded freshness signal, never
// off index-readiness.
function isLowConfidenceFreshness(freshness) {
  return freshness === 'stale' || freshness === 'timeout';
}

// Plan #14 Step A: references evidence contract. Mirrors agent-code-intel
// 0.1.21's load-bearing primitive — only `evidence.exhaustive === true`
// is a safe signal that empty/short results justify an absence claim
// ("no callers", "dead code"). Structured causes let agents recover
// (their `fallback` field) instead of guessing.
//
// noValueAdded is kept as a one-release compat shim so existing callers
// don't break in lockstep; new code MUST read `evidence.exhaustive`.
//
// Cause enum (semantics tight per senior-dev review):
//   cold_index       — no workspace-warm evidence yet (or freshness=cold/unknown w/ empty)
//   timeout          — server didn't respond within bound
//   unsupported      — no LSP / language unsupported / capability missing
//   definition_only  — refs returned only contain the symbol's declaration, no callsites
//   stale_index      — index reported stale during request
//   unknown          — adapter could not classify (old freshness signal)
function locationKey(file, range) {
  if (!file || !range) return '';
  return `${file}:${range.start?.line}:${range.start?.col}-${range.end?.line}:${range.end?.col}`;
}

export function splitDefinitionFromReferences(refs, defs) {
  // Build a set of (file, range) keys for the symbol's definitions so we
  // can subtract them from the references list. clangd/LSP often include
  // the declaration in references results.
  const defKeys = new Set();
  for (const d of (defs || [])) {
    if (d?.file && d?.range) defKeys.add(locationKey(d.file, d.range));
  }
  const callsiteLocations = [];
  const definitionLocations = [];
  for (const r of refs) {
    if (defKeys.has(locationKey(r.file, r.range))) definitionLocations.push(r);
    else callsiteLocations.push(r);
  }
  return { callsiteLocations, definitionLocations };
}

// THE VERDICT IS STRUCTURED; THE REASONING MUST NOT BE SAID TWICE.
//
// Field feedback (the field test, 2026-07-30) named this the single most ANNOYING thing
// about the tool. `exhaustive` is perfect — one field, branch on it, done — and
// sitting beside it was a ~300-word prose paragraph duplicated BYTE-FOR-BYTE between
// `fallback` and `warnings[0]`, on every degraded call. The reader must scan the wall
// of text to discover whether the structured field they already hold means anything,
// and then reads the identical text a second time.
//
// Friction like this decides whether a tool gets reached for, and it is invisible to
// every correctness test — a full day of them passed over it. One choke point rather
// than fifteen return sites, so it cannot regress per-branch: `fallback` owns the
// actionable remedy, and `warnings` carries only what is NOT already said there.
/**
 * What is worth warming to reach a symbol, phrased for the language that will read it.
 *
 * Two true statements about how a symbol is reached, not an enumeration to extend per backend:
 * C++ resolves through the include graph, so headers matter; every other backend here resolves
 * through imports. An unrecognised language gets the neutral form rather than inheriting C++'s.
 */
function warmupHint(language) {
  return String(language || '').toLowerCase() === 'cpp' ? 'callers + headers' : 'callers + importers';
}

/**
 * Auto-prewarm is implemented for C++ only — it selects sibling translation units from the compile
 * database, which has no analogue in the other backends. Exported so a test can assert the wording
 * rather than re-typing a literal that could drift.
 *
 * ⚠ It names PREWARM as the missing thing, never the language. The language is supported; this one
 * optimisation is not built for it.
 */
export const PREWARM_NOT_IMPLEMENTED = 'prewarm_not_implemented_for_language';

export function buildReferencesEvidence(args) {
  // ONE choke point, so the stamp cannot be missing from a branch. Fifteen return sites in the
  // inner function is exactly how a per-branch field goes absent on the one path that matters.
  //
  // ⚠ `contractVersion` DEFAULTS TO 1 WHEN ABSENT, which is what makes the negotiation safe: every
  // existing caller — including every test written before this existed — keeps receiving contract
  // 1 with the deprecated booleans. Silence is not consent.
  return applyEvidenceContract(
    dedupeEvidenceProse(buildReferencesEvidenceInner(args)),
    args?.contractVersion ?? DEFAULT_EVIDENCE_CONTRACT_VERSION,
  );
}

export function dedupeEvidenceProse(ev) {
  if (!ev || !Array.isArray(ev.warnings) || ev.warnings.length === 0) return ev;
  const fallback = typeof ev.fallback === 'string' ? ev.fallback.trim() : null;
  const warnings = ev.warnings.filter((w) => typeof w === 'string' && w.trim() && w.trim() !== fallback);
  return warnings.length === ev.warnings.length ? ev : { ...ev, warnings };
}

function buildReferencesEvidenceInner({ freshness, callsiteCount, defCount, resultState, coverage, shapeWarnings = [], language }) {
  // ⛔ SHAPE WARNINGS ATTACH ONLY TO AN EMPTY CALLER SET. A field agent's sharpest complaint was
  // that the identical caveat block renders whether or not it bears on the decision, "which trains
  // me to skim it in the one case where it decides everything". A shape that might hide a caller is
  // irrelevant to a result that already FOUND one. Guarded here rather than at the call site so a
  // future branch cannot leak it into a non-empty answer.
  const warnings = (callsiteCount === 0 && Array.isArray(shapeWarnings)) ? [...shapeWarnings] : [];
  // FALSE-EXHAUSTIVE GUARD (2026-06-02): a fresh index + >=1 callsite is NOT
  // enough to claim exhaustive. clangd's references only sees TUs its index
  // covers; when the compile DB is foreign (Linux/WSL DB on a host clangd) or a
  // unity build with absent per-source TUs, the index is silently PARTIAL and
  // real callers are invisible — so a non-empty set is a FLOOR, not a ceiling.
  // Downgrade to non-exhaustive with the concrete reason. (coverage may be
  // undefined for non-cpp / callers that don't pass it -> treated as trustworthy.)
  if (freshness === 'fresh' && callsiteCount > 0 && coverage && coverage.complete === false) {
    // CAUSE HONESTY (field report, 2026-07-27). We correctly said exhaustive:false,
    // then asserted cause "partial_compile_db_coverage" and prescribed "export
    // compile commands for all your targets" — on a case where ALL eight real
    // call sites were in the SAME TU as the definition, a TU clangd had demonstrably
    // indexed. Cross-TU coverage could not explain a single miss, and the
    // prescribed fix would have recovered ZERO of them. Someone spends a day
    // regenerating a compile DB and the number does not move.
    //
    // That is the same error the reporter had made by hand that morning: correctly
    // detecting something was missing, confidently wrong about WHY — and it is
    // worse from a tool, because a banner reads as machine-verified. An honest
    // exhaustive:false has to be honest about the cause too, or the remedy
    // misdirects.
    //
    // So: only attribute the repo-wide coverage gap when the queried file itself
    // is NOT covered. When the file IS covered, the gap may still hide callers in
    // other unindexed TUs — say that as a possibility — but do not name it as THE
    // cause or prescribe its fix, because it cannot explain a miss inside this file.
    const fileIsCovered = coverage.fileUncovered !== true;
    const ratioOnly = fileIsCovered
      && coverage.poorlyCovered === true
      && !coverage.foreignToolchain
      && !coverage.unityUnexpanded
      && !coverage.noFirstParty;
    if (ratioOnly) {
      const note = 'the caller set is INCOMPLETE but the cause is not established: this file IS in the compile DB, so '
        + 'misses inside it are NOT explained by compile-DB coverage and regenerating the DB may recover none of them. '
        + `Repo-wide coverage is partial (${coverage.reason ? 'see coverage detail' : 'some TUs unindexed'}), which could hide callers in OTHER files. `
        + 'Verify with rg before any "no callers / dead code / safe to delete" claim.';
      warnings.push(note);
      return {
        ready: true, degraded: true, cause: 'coverage_unknown', confidence: 'medium',
        exhaustive: false,
        fallback: note,
        warnings,
      };
    }
    warnings.push(coverage.reason || 'compile-DB coverage is incomplete — caller set may be a floor, not exhaustive');
    return {
      ready: true, degraded: true, cause: coverageCause(coverage), confidence: 'medium',
      exhaustive: false,
      fallback: coverage.reason || 'compile DB does not fully cover this repo; verify callers with rg before any delete/rename',
      warnings,
    };
  }
  // Misdiagnosis fix (2026-06-02): if the compile DB is known-incomplete, surface
  // the actionable remedy on EVERY degraded path below — not only the
  // fresh+callsites one (which already returned above). Without this, a foreign-DB
  // session that never warms past cold/unknown is told to "retry / pass
  // warmupFiles" forever instead of "fix the index (APG_CLANGD_WSL=1 / expand
  // unity)". Does NOT affect the exhaustive grant: that path requires fresh +
  // callsites, which with incomplete coverage already returned at the gate above.
  //
  // GAP CLOSED (field report, 2026-07-27): the cause-honesty fix above only
  // guarded the fresh+callsites branch, so the "FIX: export compile commands for
  // all your targets" text still reached users on the ready:false / cause
  // "unknown" path — for a file that IS in the compile DB. Same misdirection,
  // different branch: regenerate a DB that already contains the file, recover
  // nothing. The rule is the same everywhere — a repo-wide coverage gap can hide
  // callers in OTHER files, but never explains anything about THIS one when this
  // one is covered.
  if (coverage && coverage.complete === false && coverage.reason) {
    const fileCovered = coverage.fileUncovered !== true;
    const ratioOnly = fileCovered
      && coverage.poorlyCovered === true
      && !coverage.foreignToolchain
      && !coverage.unityUnexpanded
      && !coverage.noFirstParty;
    warnings.push(ratioOnly
      ? 'repo-wide compile-DB coverage is partial, which could hide callers in OTHER files — but this file IS in the compile DB, so it does not explain anything missing from this one (regenerating the DB may recover nothing here).'
      : coverage.reason);
  }
  // FAIL-CLOSED GATE (P0-2, 2026-07-26). Previously this branch granted
  // exhaustive whenever the index was fresh and returned >=1 callsite, and the
  // downgrade above only fired on `coverage.complete === false`. So UNKNOWN
  // coverage — undefined, null, or a probe that could not decide — was treated
  // as PROVEN coverage. That is the unsafe default on the one flag our contract
  // says licenses "no callers / dead code / safe to delete".
  //
  // `exhaustive:true` now requires POSITIVE proof. Silence is not proof.
  // ⛔ DEFENCE IN DEPTH ON THE CENSUS CARRIER (P0, 2026-08-19). `complete` is computed upstream
  // and already refuses a recalled census — but the site that ISSUES the grant must verify the
  // carrier itself rather than trusting a boolean computed somewhere else. That is the
  // difference between establishing the route and checking a different shape, which is the
  // shape of nearly every defect found in this codebase this month.
  //
  // the reviewer's second counterexample: the on-disk population census is TTL-cached, so a
  // caller-bearing source added in-session left the denominator describing a repo that no
  // longer existed, and exhaustive:true was re-issued over it.
  if (freshness === 'fresh' && callsiteCount > 0 && coverage && coverage.censusFresh === false) {
    warnings.push(
      'the first-party source census backing this coverage figure was recalled from cache, not '
      + 'measured during this call, so a source added since then is absent from the denominator. '
      + 'The caller set is a FLOOR — verify with rg before any "no callers / dead code / safe to '
      + 'delete" claim.',
    );
    return {
      ready: true, degraded: true, cause: 'coverage_census_stale', confidence: 'medium',
      exhaustive: false,
      fallback: 'retry after the census TTL expires, or verify with rg before absence claims',
      warnings,
    };
  }
  if (freshness === 'fresh' && callsiteCount > 0 && coverage?.complete !== true) {
    warnings.push(
      'compile-DB / project coverage could not be verified for this query, so the caller set is a FLOOR, '
      + 'not a complete set — it is NOT a completeness oracle. Verify with rg before any "no callers / '
      + 'dead code / safe to delete" claim.',
    );
    return {
      ready: true, degraded: true, cause: 'coverage_unknown', confidence: 'medium',
      exhaustive: false,
      fallback: 'coverage for this query is unproven; confirm with code_intel_references on the declaring TU or rg before absence claims',
      warnings,
    };
  }
  // ⛔⛔⛔ REMEDY 3 — MEMBERSHIP IS SELECTION, NOT SUCCESS. the reviewer executed this on
  // 7a46e4c, AFTER the coverage fix: two sources, both in compile_commands, ratio 1, census
  // fresh — and one of them carried a compile command missing an include path, so clangd could
  // not compile it. Its caller was absent from the result and the verb still returned
  // exhaustive:true, cause:null, confidence:'high'.
  //
  // ★ Upstream mechanism, from clangd's own source: Background.cpp:331-345 logs `Indexed <TU>`
  // and, on an uncompilable diagnostic, `Failed to compile <TU>, index may be incomplete` — but
  // BackgroundQueue.cpp:43,49 increments `Completed` after EVERY task regardless of outcome. So
  // `$/progress` draining to idle proves that all tasks TERMINATED, never that they succeeded.
  // That is exactly why the `fresh` bit stayed green over a failed TU.
  //
  // ⇒ We can observe which TUs were SELECTED and cannot observe which were INDEXED. A
  // completeness claim over an unobserved population is the 90%-threshold defect one layer in:
  // there, a ratio stood in for coverage; here, membership stands in for success. The grant is
  // WITHHELD until an attested index generation exists.
  //
  // ⚠ WHY THIS COSTS LESS THAN IT LOOKS. The grant only ever fired with callsiteCount > 0 —
  // "here are N callers and that is all of them". The zero-caller shape that licenses a
  // DELETION already returns definition_only/exhaustive:false and never had it. So this removes
  // a claim proven false in exactly the case where it fired, and removes nothing from deletion
  // safety, which never had the grant to begin with.
  //
  // ⚠ AND THE DIMENSIONS ARE SPLIT RATHER THAN COLLAPSED, which is dev's usability ruling: a
  // refusal that returns nothing useful teaches agents to stop reading the field. Each returned
  // location is still COMPILER-RESOLVED; it is the SET that is a floor. `repositoryExhaustive`
  // stays a separate field from any scoped completeness, so a build-config-scoped answer can
  // never be promoted into a repo-wide deletion licence by collapsing the two.
  if (freshness === 'fresh' && callsiteCount > 0) {
    warnings.push(
      'the compile DB / project config selects which files the language server MAY index; it '
      + 'does not report which it actually DID. A file present in it can still fail to compile '
      + '(a missing include path is enough) and its callers are then invisible, while background '
      + 'indexing still reports idle. Returned locations are compiler-resolved and precise; the '
      + 'SET is a floor. Verify with rg before any "no callers / dead code / safe to delete" claim.',
    );
    return {
      ready: true,
      degraded: true,
      cause: 'index_population_unattested',
      confidence: 'medium',
      exhaustive: false,
      repositoryExhaustive: false,
      resultScope: 'clangd_current_index',
      indexPopulation: 'unattested',
      completeness: 'floor',
      precision: 'compiler_resolved',
      fallback: 'each returned location is compiler-resolved; for absence, verify with rg',
      warnings,
    };
  }
  if (freshness === 'fresh' && callsiteCount === 0 && defCount > 0) {
    warnings.push('definition-only references are not safe evidence of no callers');
    return {
      ready: true, degraded: true, cause: 'definition_only', confidence: 'low',
      exhaustive: false, fallback: 'pass warmupFiles[] of likely callers and retry; fall back to grep for low-confidence sweep', warnings
    };
  }
  if (freshness === 'stale') {
    // ★ "STALE" MEANS TWO DIFFERENT THINGS AND WE WERE SAYING BOTH WITH ONE WORD.
    //
    // This is the LIVE SESSION's warmth — clangd has not confirmed its in-memory
    // index for this query — and it is unrelated to whether the graph snapshot
    // matches HEAD, which graph_health also calls "stale". A field user got
    // `cause: stale_index, confidence: low, exhaustive: false` on an answer that was
    // 6/6 CORRECT against ripgrep ground truth, while graph_health seconds later
    // reported stale:false, indexReady:true, drift resolved (the field test,
    // 2026-07-31). Two surfaces, one vocabulary, opposite verdicts.
    //
    // His point is the one that matters, and it is the same argument he made about
    // advice-shaped filler: "the floor being honest is what makes it valuable; the
    // floor being reflexively pessimistic is what makes it ignorable." A trust field
    // that cries low-confidence over correct answers teaches a reader to stop
    // reading evidence.exhaustive — which costs us the cases where it is right.
    //
    // The verdict does not change: an unconfirmed live index genuinely cannot
    // attest exhaustiveness, and softening that would be the false-exhaustive bug.
    // What changes is that the message says WHICH staleness it means and stops
    // implying the graph is out of date.
    return {
      ready: false, degraded: true, cause: 'stale_index', confidence: 'low',
      exhaustive: false,
      scope: 'live_session',
      fallback: 'the LIVE language-server session has not confirmed its index for this query — this is NOT the graph being behind HEAD (graph_health reports that separately). '
        + 'Results already returned are still real; only COMPLETENESS is unattested. Raise waitForReadyMs or pass warmupFiles[] and retry before treating any absence as safe.',
      warnings
    };
  }
  if (freshness === 'timeout') {
    return {
      ready: false, degraded: true, cause: 'timeout', confidence: 'low',
      exhaustive: false, fallback: 'raise waitForReadyMs / retry; absence not safe', warnings
    };
  }
  if (freshness === 'cold' || (freshness === 'unknown' && callsiteCount === 0)) {
    return {
      ready: false, degraded: true, cause: 'cold_index', confidence: 'low',
      // ⛔ THIS USED TO SAY "headers" TO EVERY LANGUAGE. A JavaScript agent was told to warm its
      // headers, in the one place an empty result most needs signal. The branch is on a real
      // distinction rather than a language list: C++ reaches a symbol through the include graph,
      // everything else through importers. An unknown language gets the neutral form.
      exhaustive: false, fallback: `pass warmupFiles[] (${warmupHint(language)}), or wait_for_ready, then retry; absence not safe until evidence.ready=true`, warnings
    };
  }
  // freshness='unknown' with callsites — server gave us data, just no readiness signal.
  //
  // ⛔ BUT "unknown" WAS OFTEN A LIE OF OMISSION, AND A FIELD AGENT PAID 26,627 ms FOR IT. It
  // passed waitForReadyMs:25000 on a repo with no compile_commands.json, waited the full budget,
  // and was told `cause: "unknown"` — while the SAME response already carried the coverage reason
  // "no compile_commands.json — clangd has no index". The cause was not unknown to us. We simply
  // did not consult the object we were already holding.
  //
  // ⚠ THIS CHANGES THE CAUSE STRING ONLY. An earlier attempt tried to SKIP the wait in this case
  // and was rejected by its own experiment: without the wait, reference resolution becomes a race
  // (refs=0, refs=0, refs=1 on identical bytes). The wait was load-bearing for caller recovery, so it
  // stays. NOT a proven determinism guarantee — the waited arm was not repeated. See docs/evidence/wait-short-circuit/FINDING.md.
  //
  // Signature of "no DB at all", as measured rather than assumed — contrast with a PARTIAL DB,
  // which reports partial:true and a non-zero firstPartyCount:
  //     no DB    complete:false partial:false firstPartyCount:0 kind:'compile_db'
  //     partial  complete:false partial:true  firstPartyCount:5 kind:'compile_db'
  if (coverage && coverage.kind === 'compile_db' && coverage.complete === false
      && coverage.partial === false && coverage.firstPartyCount === 0) {
    return {
      ready: false, degraded: false, cause: 'no_compile_db', confidence: 'medium',
      exhaustive: false,
      fallback: 'no compile_commands.json was found, so clangd has no index and readiness can '
        + 'never be reported for this repo — raising waitForReadyMs will not change that. Results '
        + 'already returned are real; only COMPLETENESS is unattested. Generate a compile DB '
        + '(-DCMAKE_EXPORT_COMPILE_COMMANDS=ON) before any absence-dependent decision.',
      warnings,
    };
  }
  return {
    ready: false, degraded: false, cause: 'unknown', confidence: 'medium',
    exhaustive: false, fallback: 'absence claims unsafe without readiness signal; result is otherwise usable', warnings
  };
}

export function buildDefinitionsEvidence({ freshness, defCount, coverage }) {
  // P0-2: this took NO coverage input at all, so a partial index yielded
  // "this is THE definition" unconditionally. Same fail-closed rule as
  // references — an unproven index cannot attest that a definition set is
  // complete (overloads / out-of-line definitions in unindexed TUs are exactly
  // what goes missing).
  if (freshness === 'fresh' && defCount > 0 && coverage?.complete !== true) {
    // M3: name the REAL cause. `coverage_unknown` means "we could not decide";
    // when coverage was decided and came back incomplete, the honest cause is
    // the specific one (partial_compile_db_coverage / partial_tsconfig_scope /
    // python_dynamic_dispatch) — same rule the references path uses.
    const decided = coverage?.complete === false;
    return {
      ready: true, degraded: true, cause: decided ? coverageCause(coverage) : 'coverage_unknown', confidence: 'medium',
      exhaustive: false,
      fallback: (decided && coverage.reason)
        || 'coverage for this query is unproven; the definition set may be incomplete (overloads / out-of-line definitions in unindexed TUs) — verify with rg before absence claims',
      warnings: [(decided && coverage.reason)
        || 'compile-DB / project coverage could not be verified for this query — the definition set is a FLOOR, not a complete set'],
    };
  }
  // ⛔⛔ FALSIFIED FOR DEFINITIONS TOO, executed against bd9034f and real clangd. I had left
  // this granting on the grounds that the reference counterexample did not bound it;
  // the reviewer built the definition-specific one rather than let me guess:
  //   include/api.h declares target(); src/definition.cpp holds the real out-of-line
  //   definition; BOTH source paths are in compile_commands (2/2, ratio 1, censusFresh).
  //   definition.cpp's DB command omits the include path -> rc 1, 'api.h' file not found.
  //   Result: returned definitions = include/api.h:2 (the DECLARATION), not
  //   src/definition.cpp:2, with exhaustive:true / cause:null / confidence:'high'.
  //
  // ⇒ Two separate defects in one result. The same unobserved index population loses a real
  // definition — so a bad RENAME follows the way a bad delete followed the reference case. AND
  // clangd's definition request can fall back to a DECLARATION while our field is called
  // `definitions`, so even the returned location is not necessarily what the name promises.
  //
  // ★ THE LESSON IS ABOUT MY SCOPING, NOT THE CODE. Declining to extend a finding to an
  // untested surface was the right instinct and the wrong outcome: the honest move was to ASK
  // for the fixture, which is what happened, rather than to leave a grant standing on the
  // absence of a counterexample. Absence of a counterexample is not evidence of soundness.
  if (freshness === 'fresh' && defCount > 0) {
    return {
      ready: true,
      degraded: true,
      cause: 'index_population_unattested',
      confidence: 'medium',
      exhaustive: false,
      repositoryExhaustive: false,
      resultScope: 'clangd_current_index',
      indexPopulation: 'unattested',
      completeness: 'floor',
      // ⚠ NARROWER THAN THE REFERENCE WORDING, deliberately. The fixture proves the returned
      // location is compiler-resolved but NOT necessarily a definition, so claiming
      // `compiler_resolved` here would restate the defect as a guarantee.
      precision: 'compiler_resolved_target',
      resolutionKind: 'definition_or_declaration',
      fallback: 'the returned target is compiler-resolved but may be a DECLARATION rather than '
        + 'the definition, and out-of-line definitions in unindexed TUs are invisible — verify '
        + 'with rg before a rename or an absence claim',
      warnings: [
        'the compile DB / project config selects which files may be indexed, not which were. A '
        + 'file present in it can still fail to compile, and its out-of-line definition is then '
        + 'invisible while the definition request silently falls back to a declaration.',
      ],
    };
  }
  if (freshness === 'stale') return { ready: false, degraded: true, cause: 'stale_index', confidence: 'low', exhaustive: false, fallback: 'wait_for_ready then retry', warnings: [] };
  if (freshness === 'timeout') return { ready: false, degraded: true, cause: 'timeout', confidence: 'low', exhaustive: false, fallback: 'raise waitForReadyMs / retry', warnings: [] };
  if (freshness === 'cold' || (freshness === 'unknown' && defCount === 0)) {
    return { ready: false, degraded: true, cause: 'cold_index', confidence: 'low', exhaustive: false, fallback: 'pass warmupFiles[] (declaring TU + headers), or wait_for_ready, then retry', warnings: [] };
  }
  return { ready: false, degraded: false, cause: 'unknown', confidence: 'medium', exhaustive: false, fallback: 'usable result; readiness signal missing', warnings: [] };
}

// Compat shim: noValueAdded was the Plan #11 single-bit signal. Keep
// emitting it for one release so existing callers don't break in
// lockstep; new code MUST read `evidence.exhaustive`. Removed in a
// follow-up after consumers migrate.
function markNoValueAdded(result) {
  if (result.status !== 'ok') return result;
  if (!isLowConfidenceFreshness(result.freshness)) return result;
  const emptySemanticResult =
    (Array.isArray(result.references) && result.references.length === 0)
    || (Array.isArray(result.definitions) && result.definitions.length === 0)
    || result.hover === null;
  if (emptySemanticResult) return { ...result, noValueAdded: true };
  return result;
}


export async function openIfNeeded(session, file) {
  const abs = path.isAbsolute(file) ? file : path.join(session.projectRoot, file);
  const uri = pathToFileURL(abs).toString();
  if (!session.openDocState) session.openDocState = new Map();
  let stat = null;
  try { stat = fs.statSync(abs); } catch { /* missing file — handled below */ }

  if (session.openedUris.has(uri)) {
    // Already open. Audit 2026-06-12 B2: re-sync if the file changed on disk
    // since we last sent it, otherwise the server answers references/diagnostics/
    // hierarchy against STALE text (drifted line/col, and exhaustive:true on code
    // that no longer exists). Cheap stat (mtime+size) gates the re-read.
    const prev = session.openDocState.get(uri);
    const cur = stat ? { mtimeMs: stat.mtimeMs, size: stat.size } : null;
    const changed = cur && (!prev || prev.mtimeMs !== cur.mtimeMs || prev.size !== cur.size);
    if (changed) {
      let text = '';
      try { text = fs.readFileSync(abs, 'utf8'); } catch { /* leave empty */ }
      const version = (prev?.version || 1) + 1;
      // ⛔ THE FAILURE WAS SWALLOWED AND THE STATE UPDATED ANYWAY. the reviewer, reading for
      // the receipt's carrier binding: `didChange` threw, the catch dropped it, and the very
      // next line recorded the new version/mtime/size as though the server had accepted it. So
      // our record said "synced" while clangd still held the OLD text — and every answer after
      // that was against text nobody could see was stale.
      //
      // ⇒ Record ONLY what was successfully sent, and remember the failure. `sentSha256` is the
      // exact carrier: a hash of the bytes the server actually received, not of whatever is on
      // disk when someone asks later. A post-hoc disk read is a LOOKALIKE, and binding a claim
      // to a lookalike is the side-channel defect that made the first receipt replay pass.
      let sent = false;
      try {
        await session.client.didChange(uri, text, version);
        sent = true;
      } catch (err) {
        if (!session.docSyncFailures) session.docSyncFailures = new Map();
        session.docSyncFailures.set(uri, String(err?.message || err));
      }
      if (sent) {
        session.docSyncFailures?.delete(uri);
        session.openDocState.set(uri, {
          version,
          mtimeMs: cur.mtimeMs,
          size: cur.size,
          sentSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
          sentBytes: Buffer.byteLength(text, 'utf8'),
        });
      }
    }
    return uri;
  }

  let text = '';
  try { text = fs.readFileSync(abs, 'utf8'); } catch { /* leave empty */ }
  // Same rule on the open path: the state is written only after the send succeeds, and it
  // carries the hash of the bytes that were sent. A throw here propagates (it always has), so
  // there is no swallowed-failure branch to guard — but the carrier must still be recorded, or
  // a receipt would have nothing truthful to bind to.
  await session.client.didOpen(uri, session.language, text);
  session.openedUris.add(uri);
  session.docSyncFailures?.delete(uri);
  session.openDocState.set(uri, {
    version: 1,
    mtimeMs: stat?.mtimeMs ?? 0,
    size: stat?.size ?? 0,
    sentSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    sentBytes: Buffer.byteLength(text, 'utf8'),
  });
  return uri;
}

/**
 * Close every open file but `files`. A server answers from its own copy of an open file, so a file left open from an
 * earlier question gives old lines once somebody edits it, and a session that lives for days would keep collecting them.
 * Called after `files` are opened, never before: a TypeScript server drops a project none of whose files is open.
 */
async function closeOtherFiles(session, files) {
  const named = new Set(files.map((file) => pathToFileURL(path.isAbsolute(file) ? file : path.join(session.projectRoot, file)).toString()));
  for (const uri of [...session.openedUris]) {
    if (named.has(uri)) continue;
    await session.client.didClose(uri);
    session.openedUris.delete(uri);
    session.openDocState?.delete(uri);
    session.docSyncFailures?.delete(uri);
  }
}

// Plan #14 Step B: bounded auto-prewarm for cold navigation sessions.
// Only fires when the session is cold (no workspace files opened yet)
// AND the caller didn't pass an explicit warmupFiles[] list. Honors
// APG_DISABLE_PREWARM=1. Returns { addedFiles[], stats } for telemetry.
function planAutoPrewarm(session, queriedFile, callerWarmupFiles, prewarmCap) {
  // Caller knew best — skip auto-prewarm.
  if (Array.isArray(callerWarmupFiles) && callerWarmupFiles.length > 0) {
    return { addedFiles: [], stats: { cap: prewarmCap ?? null, skipped: false, source: 'caller_provided' } };
  }
  // Already warm — no need to prewarm.
  if (session.client.workspaceWarmCount > 0) {
    return { addedFiles: [], stats: { cap: prewarmCap ?? null, skipped: false, source: 'already_warm' } };
  }
  // ⛔ THIS SAID 'unsupported_language' ABOUT LANGUAGES THIS SERVER SUPPORTS. A Python reference
  // answer carried `prewarmSource: "unsupported_language"` while pyright was serving that very query
  // (provenance came back "pyright@live"). Auto-prewarm is implemented for C++ only, which is a fine
  // feature boundary — but the word denied something else entirely, and an agent reading it learns
  // that the tool cannot handle its language. It can.
  if (session.language !== 'cpp') {
    return { addedFiles: [], stats: { cap: prewarmCap ?? null, skipped: false, source: PREWARM_NOT_IMPLEMENTED } };
  }
  const result = selectCppPrewarmFiles({
    projectRoot: session.projectRoot,
    queriedFile,
    cap: prewarmCap,
    // Let prewarm consult the call graph. Without this it picks warmup files by
    // DIRECTORY ORDER while we hold the answer — measured at ~22s of warming
    // non-callers, still returning non-exhaustive (the field test, 2026-07-31).
    openDb: openExistingDb,
  });
  return { addedFiles: result.files, stats: result.stats };
}

async function batchWarmup(session, files, warmupMs) {
  // Open every requested file before collection — closes the transient
  // unresolved-symbol noise window on newly added cross-file symbols.
  const uris = [];
  for (const f of files) uris.push(await openIfNeeded(session, f));

  // Plan #11 Fix 3: a cold session gets one longer warm-up; warm sessions
  // stay low-latency. Caller may override via warmupMs.
  const settle = Number.isFinite(warmupMs) ? Math.max(0, warmupMs)
    : (session.warmedOnce ? DEFAULT_WARMUP_MS : COLD_WARMUP_MS);

  // WAIT FOR THE PARSE SIGNAL, NOT FOR A DURATION.
  //
  // This slept a fixed `settle` and called it warm. A fixed sleep is a TIMING
  // PROXY for "the server has parsed these files", and it is only as good as the
  // machine is idle: under load — several language servers competing, a busy CI
  // box — the sleep expires before the AST exists and the cross-TU callers in
  // those files are legitimately absent from the answer. The caller then gets an
  // UNDERCOUNT that looks like a complete result, which is the failure this whole
  // trust layer exists to prevent.
  //
  // Surfaced as a test that failed only under full-suite concurrency; the same
  // race hits a real agent on a loaded machine, silently. clangd's first
  // diagnostics publish for a URI IS the parse-complete signal, and the hierarchy
  // verb already uses it for exactly this — so this is applying an existing
  // mechanism where it was missing, not inventing one.
  //
  // Falls back to the sleep when the client cannot report publishes, and the
  // settle remains the hard ceiling either way, so this can only ever return
  // sooner or equally warm — never later.
  const canWaitParse = typeof session.client.waitForDiagnostics === 'function'
    && typeof session.client.diagnosticPublishCount === 'function';
  if (canWaitParse && uris.length > 0) {
    const deadline = Date.now() + settle;
    await Promise.all(uris.filter(Boolean).map(async (uri) => {
      if (session.client.diagnosticPublishCount(uri) > 0) return; // already parsed
      const remaining = deadline - Date.now();
      if (remaining > 0) await session.client.waitForDiagnostics(uri, 0, remaining);
    }));
  } else {
    await new Promise(r => setTimeout(r, settle));
  }
  session.warmedOnce = true;
}

/**
 * Wait up to `waitForReadyMs` for the session's navigation freshness, and return it.
 *
 * ⛔ THIS USED TO BURN THE WHOLE BUDGET TO LEARN NOTHING. `client.waitForReady` resolves on the
 * ready-waiter set or times out. In the ON-DISK-INDEX state — clangd found an index already built,
 * so no `$/progress` ever fires — `indexingState` never becomes `'ready'`, no waiter is ever
 * resolved, and the call returns `navigationFreshness()` only after the FULL budget expires.
 * Measured on a real client: `waitForReady(1200)` -> `"unknown"` in 1209 ms, while
 * `waitForIndexReady({1200})` -> `{ ready: true, reason: 'no_progress_signalled' }` in 248 ms.
 * A caller passing 15000 paid fifteen seconds for a verdict available in a fraction of it.
 *
 * ⛔⛔ AND THE VERDICT IS DELIBERATELY UNCHANGED. `waitForIndexReady` is used ONLY to learn when
 * there is nothing left to wait for; the value returned is still `navigationFreshness()`, exactly
 * what the old path produced. `freshness === 'fresh'` gates seven strong-evidence branches, so
 * mapping `no_progress_signalled` to `'fresh'` would be a CLAIM-STRENGTHENING change — and it would
 * rest on inferring readiness from the ABSENCE of a progress signal, in a codebase whose position is
 * that an absence is not evidence. That half is refused here and argued separately.
 * See docs/evidence/m2-contract/PREREGISTERED-routing-waitForReadyMs-through-waitForIndexReady.md
 *
 * ⚠ `settleMs` KEEPS ITS DEFAULT. It exists because a `$/progress begin` can arrive a beat after
 * `didOpen`; shrinking it would return early on a session that was about to index and forfeit the
 * `'fresh'` verdict the long wait legitimately earns. The win is 15000 -> ~1500, not 15000 -> ~0.
 *
 * ⚠ A ZERO BUDGET STILL COSTS NOTHING — the early `<= 0` return is checked by its own test, because
 * a latency fix that taxes callers who never asked to wait is not a latency fix.
 */
export async function awaitFreshness(session, waitForReadyMs = 0) {
  if (typeof session.client.waitForReady !== 'function') return 'unknown';
  const budget = Math.min(Math.max(Number(waitForReadyMs) || 0, 0), 30000);
  if (budget <= 0) return session.client.waitForReady(0);
  if (typeof session.client.waitForIndexReady === 'function') {
    // A server that said nothing during one whole grace window, as TypeScript's does without a tsconfig.json, says
    // nothing later either. Waiting it out again cost every further question 1.5 s.
    if (session.neverReports && session.client.navigationFreshness() === 'unknown') return 'unknown';
    // Resolves as soon as there is no background work left — immediately when already fresh, after
    // the grace window when the index was already on disk, and after the drain when indexing is
    // genuinely in flight. Its `ready` flag is intentionally discarded.
    await session.client.waitForIndexReady({ timeoutMs: budget });
    const freshness = session.client.navigationFreshness();
    session.neverReports = freshness === 'unknown';
    return freshness;
  }
  return session.client.waitForReady(budget);
}

// A bare `catch { return uri }` here shipped raw `file:///C:/...` URIs as if they
// were repo-relative paths whenever clangd's canonical form differed from
// repoRoot's (8.3 short names, junctions, drive-letter case). See
// uriToRepoRelativeSafe — it normalizes through realpath on both sides and never
// returns a URI for a path that IS inside the repo.
// A `#include` clangd could not resolve is fatal to the whole translation unit: no AST is built,
// so every reference/hierarchy answer derived from it is empty for a reason that has nothing to do
// with the code. Reads diagnostics the client already holds — see the call site for why this
// matters more than any single caller set.
//
// Matched on the message rather than an error code because clang does not assign include failures
// a distinct LSP code; the phrasing ("'cstddef' file not found") is stable across clang versions
// and is what clangd actually publishes.
const MISSING_INCLUDE_RE = /['"<]([^'"<>]+)['">]\s+file not found/i;

export function fatalIncludeErrors(session, uri) {
  let diagnostics = [];
  try {
    diagnostics = session?.client?.diagnosticsFor?.(uri) || [];
  } catch {
    return []; // never let a diagnostics read fail the query
  }
  const out = [];
  for (const d of diagnostics) {
    // LSP severity 1 === Error. Anything softer cannot have stopped the parse.
    if (d?.severity !== 1 || typeof d?.message !== 'string') continue;
    const m = MISSING_INCLUDE_RE.exec(d.message);
    if (m) out.push({ header: m[1], message: d.message });
  }
  return out;
}

// ⛔ THIS DROPPED `ok` AND THAT IS HOW A DIRECTORY REACHED THE `file` FIELD.
//
// uriToRepoRelativeSafe deliberately returns {path, ok, reason} so a caller can tell an
// out-of-repo location from a normalized one — its own comment says that is the point. This
// wrapper returned `.path` alone, so `outside_project_root` arrived looking exactly like a repo
// file. the field test, field-testing v0.7.0: every definitionLocations[0].file came back as
// `.../VC/Tools/MSVC/14.43.34604/include` — a DIRECTORY holding 277 headers, which is
// toolset.includeDir from msvc-env.js. It appeared with ebba7de, i.e. it is mine, from today.
//
// ⚠ THE ORIGIN OF THAT URI IS NOT ESTABLISHED. the field test did not determine whether clangd emits
// it or something here invents it, and neither have I. So this does NOT claim to fix the source.
// It fixes what IS established: the one signal built to flag such a location was discarded before
// any consumer could see it, and A DIRECTORY IS NOT A SOURCE LOCATION under any origin story.
//
// The stat only runs when ok === false — rare — so the common in-repo path is untouched.
function classifyUri(uri, projectRoot) {
  const r = uriToRepoRelativeSafe(uri, projectRoot);
  if (r.ok) return { path: r.path, inRepo: true, isDirectory: false };
  let isDirectory = false;
  try { isDirectory = fs.statSync(r.path).isDirectory(); } catch { /* unreadable — not a directory we can prove */ }
  return { path: r.path, inRepo: false, isDirectory, reason: r.reason };
}

function uriToRel(uri, projectRoot) {
  return uriToRepoRelativeSafe(uri, projectRoot).path;
}

/**
 * Locations that are not real source positions, dropped with a count rather than silently.
 * A directory has no line to point at, so it cannot be a reference or a definition; leaving it in
 * inflates `telemetry.references` and the callsite count — numbers someone will quote.
 */
function dropNonLocations(entries, projectRoot) {
  const kept = [];
  let dropped = 0;
  for (const e of entries) {
    const c = classifyUri(e.__uri ?? '', projectRoot);
    if (c.isDirectory) { dropped += 1; continue; }
    kept.push(e);
  }
  return { kept, dropped };
}

/** Diagnostics for a bounded set of files. */
export async function codeIntelDiagnostics({ repoRoot, language, files = [], diagnosticsWaitMs, warmupMs, spawn }) {
  const startedAt = Date.now();
  if (!repoRoot) return errorResponse('invalid_request', 'repoRoot is required');
  if (!Array.isArray(files) || files.length === 0) return { status: 'ok', files: [], diagnostics: [] };
  const waitMs = Number.isFinite(diagnosticsWaitMs) && diagnosticsWaitMs >= 0
    ? diagnosticsWaitMs : DEFAULT_DIAGNOSTICS_WAIT_MS;
  const lang = liveLanguageFor({ language, file: files[0] });
  if (!lang) return errorResponse('language_unsupported', unmappedFileMessage(files[0]));
  let session;
  try { session = await getLiveSession({ language: lang, projectRoot: repoRoot, spawn }); }
  catch (err) { return errorResponse(err.code || 'internal_error', err.message); }

  const publishCounts = new Map();
  for (const f of files) {
    const abs = path.isAbsolute(f) ? f : path.join(repoRoot, f);
    const uri = pathToFileURL(abs).toString();
    publishCounts.set(f, session.client.diagnosticPublishCount?.(uri) ?? 0);
  }

  await batchWarmup(session, files, warmupMs);
  const out = [];
  const fileResults = [];
  for (const f of files) {
    const uri = await openIfNeeded(session, f);
    const diagnosticsResult = typeof session.client.diagnostics === 'function'
      ? await session.client.diagnostics(uri, waitMs, { sincePublishCount: publishCounts.get(f) ?? 0 })
      : { freshness: 'unknown', diagnostics: session.client.diagnosticsFor(uri) };
    fileResults.push({ file: f, freshness: diagnosticsResult.freshness, diagnostics: diagnosticsResult.diagnostics.length });
    const diags = diagnosticsResult.diagnostics;
    for (const d of diags) {
      out.push({
        file: f,
        severity: ['', 'error', 'warning', 'info', 'hint'][d.severity] || 'info',
        message: d.message || '',
        range: rangeFromLsp(d.range)
      });
    }
  }
  const result = {
    status: 'ok',
    files: fileResults,
    diagnostics: out,
    telemetry: {
      operation: 'diagnostics',
      files: fileResults.length,
      diagnostics: out.length,
      latencyMs: latencyMs(startedAt),
      freshness: freshnessCounts(fileResults.map(f => f.freshness)),
      diagnosticsWaitMs: waitMs
    }
  };
  // Plan #11 Fix 1: only flag no-value when every file's freshness is an
  // explicit low-confidence signal (stale/timeout). 'unknown' + 0 diagnostics
  // is a genuine clean result, not a failure to answer.
  const allFilesAddedNoValue = fileResults.length > 0
    && out.length === 0
    && fileResults.every(f => isLowConfidenceFreshness(f.freshness));
  return allFilesAddedNoValue ? { ...result, noValueAdded: true } : result;
}

/** References for a symbol at a position. Symbol-aware via clangd.
 *  Cross-file refs require clangd to have indexed candidate callers. Pass
 *  `warmupFiles[]` (e.g. ['src/foo.cpp', 'src/bar.cpp', 'src/foo.h']) when
 *  background-index is disabled and you need clangd to consider those files. */
export async function codeIntelReferences({ repoRoot, language, file, line, col, warmupFiles = [], onlyNamedOpen = false, warmupMs, prewarmCap, waitForReadyMs = 0, spawn, acceptEvidenceContractVersion }) {
  const startedAt = Date.now();
  if (!repoRoot || !file || !line) return errorResponse('invalid_request', 'repoRoot, file and line are all required — pass file (repo-relative) and line (1-based)');
  // ⛔ NEGOTIATE BEFORE DOING ANY WORK, AND REFUSE RATHER THAN BEST-EFFORT. A client that asks for
  // a contract we do not implement must not receive a payload it will misread; handing back the
  // nearest contract we do have is the fail-open direction, because the client then believes it
  // holds something nobody emitted.
  const contract = negotiateEvidenceContract(acceptEvidenceContractVersion);
  if (!contract.ok) return errorResponse('unsupported_evidence_contract_version', contract.error);
  // The file extension is authoritative for which language server to drive, so
  // agents don't have to pass `language` for TS/Python repos (default is cpp).
  const lang = liveLanguageFor({ language, file });
  if (!lang) return errorResponse('language_unsupported', unmappedFileMessage(file));
  let session;
  try { session = await getLiveSession({ language: lang, projectRoot: repoRoot, spawn }); }
  catch (err) { return errorResponse(err.code || 'internal_error', err.message); }

  // Plan #14 Step B: auto-prewarm bounded set when session is cold and
  // caller didn't pass warmupFiles[]. Bounded to ≤ prewarmCap (default 15)
  // per senior-dev review — same-dir + compile_commands siblings only,
  // no whole-component sweep.
  const prewarm = planAutoPrewarm(session, file, warmupFiles, prewarmCap);
  const callerProvided = Array.isArray(warmupFiles) ? warmupFiles.filter(f => f && f !== file) : [];
  const batch = [file, ...callerProvided, ...prewarm.addedFiles.filter(f => f !== file && !callerProvided.includes(f))];
  await batchWarmup(session, batch, warmupMs);
  if (onlyNamedOpen) await closeOtherFiles(session, batch);
  const freshness = await awaitFreshness(session, waitForReadyMs);

  const uri = await openIfNeeded(session, file);
  const pos = { line: line - 1, character: (col || 1) - 1 };
  // ⚠ NO UNCOMMITTED-SOURCE DISCLOSURE HERE, AND THAT IS MEASURED RATHER THAN OVERLOOKED.
  //
  // The GRAPH absence paths (staleNotFoundCaveat, buildAbsenceTrustLine) name uncommitted source
  // files, because they answer from an index that deliberately excludes untracked files — so their
  // absence can be false. This verb asks the LIVE language server, which reads the working tree.
  //
  // Measured 2026-09-03 on TypeScript, both controls passing (a COMMITTED caller was found, so the
  // session was alive; a symbol with no callers returned zero, so "found" is not indiscriminate):
  // an UNCOMMITTED caller of the target WAS returned. The live path sees the working tree, so the
  // hazard the graph paths disclose does not exist here.
  //
  // ⛔ LANGUAGE-SCOPED, and the C++ case differs BY MECHANISM, not by degree: a new .cpp absent from
  // compile_commands.json is never seen by clangd at all. That limitation is separate from
  // uncommitted-ness, is already documented in the safe-to-delete skill, and is not what this note
  // is about.
  let refs = (await session.client.references(uri, pos)) || [];
  let resultState = refs.length > 0 ? 'found' : 'not_found_after_retry';
  if (refs.length === 0) {
    await new Promise(r => setTimeout(r, 60));
    refs = (await session.client.references(uri, pos)) || [];
    resultState = refs.length > 0 ? 'found' : 'not_found_after_retry';
  }

  // Plan #14 Step A: paired definition lookup so we can split callsites
  // from declaration entries (defensive — clangd under includeDeclaration:
  // false should already exclude the decl, but some servers don't honor
  // that flag). Result lets agents distinguish "no callers at all" from
  // "only the definition came back" — the latter is degraded.
  let defLocations = [];
  try {
    const defs = await session.client.definition(uri, pos);
    const defList = Array.isArray(defs) ? defs : (defs ? [defs] : []);
    // ONE pass: classify and build together. An earlier version filtered and then re-indexed
    // into defList[i], which misaligns after any drop — the classic filter-then-zip bug.
    defLocations = [];
    for (const d of defList) {
      if (!d?.uri) continue;
      const c = classifyUri(d.uri, repoRoot);
      if (c.isDirectory) continue;   // a directory has no line to point at
      defLocations.push({
        file: c.path,
        range: rangeFromLsp(d.range),
        ...(c.inRepo ? {} : { outsideRepo: true, reason: c.reason }),
      });
    }
  } catch { /* definition lookup is best-effort; absence shouldn't fail refs */ }

  // Same classification for references. A location outside the repo is KEPT (a system header is a
  // real answer) but MARKED, so it can never masquerade as a repo file; a DIRECTORY is dropped and
  // counted, because it is not a location at all and leaving it inflates telemetry.references and
  // the callsite count — numbers a reader will quote.
  let droppedNonLocations = 0;
  const allRefs = refs.map(r => {
    const c = classifyUri(r.uri, repoRoot);
    return { file: c.path, range: rangeFromLsp(r.range), provenance: liveProvenanceFor(session.language), confidence: 'high',
             ...(c.inRepo ? {} : { outsideRepo: true, reason: c.reason }), __isDir: c.isDirectory };
  }).filter(r => {
    if (r.__isDir) { droppedNonLocations += 1; return false; }
    delete r.__isDir;
    return true;
  });
  const split = splitDefinitionFromReferences(allRefs, defLocations);
  const { callsiteLocations } = split;

  // ★ definitionLocations WAS STRUCTURALLY ALWAYS EMPTY.
  //
  // The split returns the INTERSECTION of references and definitions — reference
  // entries that happen to sit at a definition location. But we request references
  // with includeDeclaration=false, so a spec-compliant server never returns the
  // declaration, so the intersection is empty by construction. The only way the
  // field was ever populated was a server IGNORING the flag.
  //
  // Meanwhile textDocument/definition was already being called and its result used
  // ONLY as a filter — we had the definition in hand and threw it away. A field
  // tester queried a symbol AT its own definition and got definitionLocations: []
  // with a documented contract saying "declaration entries split out"
  // (the field test, echoes, 2026-07-30). He isolated it by elimination — full
  // coverage, non-degraded, still zero — which is what made the mechanism findable.
  //
  // Surface what we resolved, and say WHERE it came from, because "split out of the
  // reference set" and "resolved by a definition request" are different provenance
  // and a reader comparing counts deserves to know which they have.
  const definitionLocations = split.definitionLocations.length > 0
    ? split.definitionLocations
    : defLocations.map(d => ({ ...d, provenance: liveProvenanceFor(session.language), confidence: 'high' }));
  const definitionSource = split.definitionLocations.length > 0
    ? 'split_from_references'
    : (defLocations.length > 0 ? 'definition_request' : 'none');
  // FALSE-EXHAUSTIVE GUARD: gate the exhaustive claim on whether the compile DB
  // is trustworthy for completeness (native/WSL-clangd + expanded unity), so a
  // partial index over a foreign/unity DB can't be reported as a complete
  // caller set. Best-effort — never let coverage detection fail the query.
  // Pass the queried `file` so TS coverage checks the file is actually inside the
  // nearest tsconfig project (not just that a root tsconfig exists). On a
  // detection error FAIL CLOSED — a missing guard must not let a partial index be
  // reported as exhaustive (audit 2026-06-12).
  let coverage = null;
  try { coverage = computeCoverage({ language: lang, projectRoot: repoRoot, file }); }
  catch { coverage = { complete: false, partial: true, kind: 'unknown', foreignToolchain: false, unityUnexpanded: false, reason: 'coverage detection failed — treating as partial (fail-closed)' }; }
  // ⚠ COMPUTED ONLY WHEN THE SET IS EMPTY, so the scan costs nothing on the common path. An empty
  // caller set is rare and high-stakes; a found caller needs no shape disclosure.
  // ⛔ ASK WHETHER THE SCAN APPLIES BEFORE RUNNING IT. Every detector in shape-detectors.js is C/C++
  // by construction (IMPL_EXTS, HEADER_EXTS, textual #include analysis), and this block used to run
  // for EVERY language: a JavaScript reference query came back carrying three warnings about C++
  // files in our own test fixtures. Warnings about files the caller never asked about are noise in
  // the one place an empty result most needs signal.
  let shapeWarnings = [];
  const shapeScanApplies = shapeScanAppliesTo(lang);
  if (callsiteLocations.length === 0 && shapeScanApplies) {
    try {
      const { shapeWarningsForEmptyResult, listRepoSourceScope, scanScopeNote } =
        await import('../../code-intel/shape-detectors.js');
      // ⛔ A SKIPPED SCAN USED TO LOOK EXACTLY LIKE A CLEAN ONE. Over the file cap the enumeration
      // returns [], the renderer returns [], and the agent sees an empty caller set with no
      // candidate shapes — which reads as "none found" rather than "never looked". The skip fires
      // on LARGE C/C++ repos, which is the population this verb exists for.
      const scope = listRepoSourceScope(repoRoot);
      const note = scanScopeNote(scope);
      shapeWarnings = [note, ...shapeWarningsForEmptyResult({ files: scope.files })].filter(Boolean);
    } catch { shapeWarnings = []; }
  }

  const evidence = buildReferencesEvidence({
    freshness, callsiteCount: callsiteLocations.length, defCount: definitionLocations.length || defLocations.length, resultState, coverage,
    // The remedy phrases its warm-up hint for the language that will read it — see warmupHint.
    contractVersion: contract.version, shapeWarnings, language: lang,
  });

  // ⛔ AN EMPTY CALLER SET FROM A TU THAT NEVER COMPILED IS BYTE-IDENTICAL TO A TU WITH NO
  // CALLERS. the field fleet's sentence, and it is the most expensive output this verb can produce.
  //
  // Reproduced on 2026-08-25 (scripts/probe-clangd-stdlib-env.mjs), controls in the same pass:
  // a TU with `#include <cstddef>` returned 0 references with status "ok" while an identical TU
  // without it returned 2. clang-cl locates the MSVC STL through the INCLUDE environment, and a
  // clangd we spawn inherits whatever the MCP server was launched with — commonly nothing.
  // `--query-driver=*` does not cover it; that is a GCC-style driver-interrogation mechanism.
  //
  // The diagnostics were on the client the whole time (`diagnosticsFor`), and this verb never
  // read them. So the fix is not new plumbing — it is consulting evidence we already had, and
  // refusing to hand back a bare empty list that reads as "no callers".
  const fatalIncludes = fatalIncludeErrors(session, uri);
  if (fatalIncludes.length > 0) {
    evidence.degraded = true;
    evidence.exhaustive = false;
    evidence.translationUnitFailed = true;
    evidence.missingHeaders = fatalIncludes.map((d) => d.header).filter(Boolean).slice(0, 5);
    // ⛔ THIS WAS `if (!evidence.cause)` AND IT MADE THE VALUE UNREACHABLE. The comment claimed
    // "an existing cause is more specific" — the reverse is true, and `cause` is NEVER null:
    // measured, 0 of 1,134 combinations. So the standing `index_population_unattested` always won
    // and `translation_unit_did_not_compile` could not be emitted by any input. I wrote both the
    // dead line and the skill text telling agents to branch on the name.
    //
    // ⇒ THE SPECIFIC DIAGNOSIS BEATS THE STANDING ONE. "This TU did not compile, here is the
    // header" is actionable; "the index population is unattested" is true of every call and tells
    // a reader nothing about THIS query. A standing limit must never crowd out an incident.
    evidence.cause = 'translation_unit_did_not_compile';
    const headers = evidence.missingHeaders.length
      ? ` (unresolved: ${evidence.missingHeaders.join(', ')})`
      : '';
    evidence.warnings = [
      ...(evidence.warnings || []),
      `THIS TRANSLATION UNIT DID NOT COMPILE${headers}. clangd built no AST for it, so ${callsiteLocations.length === 0 ? 'this empty result is NOT evidence of absence' : 'this result may be badly incomplete'} — do not read it as "no callers", "dead code" or "safe to delete". Verify with rg. If the unresolved names are standard headers on Windows, the clangd process is missing the MSVC environment: launch the MCP server from a Developer Command Prompt / vcvars64 shell so INCLUDE is inherited.`,
    ];
  }

  // Plan #14 Step D: sticky degraded state. Once a references call in
  // this session comes back degraded, subsequent results carry a
  // `previouslyDegraded` marker until a later ready+exhaustive result
  // clears the sticky state. The FIRST clean recovery still carries
  // the marker so an agent can see "we just recovered" — prevents
  // silently bumping confidence on a quietly-recovered cold index.
  // ⚠ A STANDING LIMITATION IS NOT AN INCIDENT, and conflating them broke this machinery the
  // moment `index_population_unattested` landed. Sticky-degraded exists to track TRANSIENT
  // degradations — a cold index, a stale one, a timeout — that a later good result can clear.
  // The unattested-index cause is permanent until an attested generation exists, so treating it
  // as an incident would (a) overwrite a real prior cause like `cold_index` so it never
  // surfaces, and (b) pin the session degraded forever with a fact that is true of every call.
  // Caught by the existing Step D test rather than by reading — the failing assertion was the
  // prior cause going missing.
  // ⭐ STEP 5 OF THE CONTRACT MIGRATION: the tracker now reads a NAMED CLASSIFICATION of the cause
  // instead of a boolean plus a hardcoded set. `degraded` is deprecated and leaving; the local
  // STANDING_CAUSES set was the classification in embryo, living in one file.
  //
  // ⚠ THIS CHANGED BEHAVIOUR IN EXACTLY ONE WAY, MEASURED ACROSS 1,890 COMBINATIONS: 378 of them,
  // all `cause: bounded_mode`, used to pin the session degraded and no longer do. That implements
  // dev's ruling — "bounded mode is not an incident; it never waits for the index BY DESIGN, so
  // nothing happened *to* that request". It is a deliberate change, not a refactor, and calling it
  // equivalent would repeat the error that reopened this step.
  //
  // ⛔ AND THE FIRST VERSION OF THIS STEP WAS WRONG. I claimed the branch could simply drop its
  // `degraded &&` term because "cause is non-null exactly when degraded is true". 336 of 1,134
  // combinations say otherwise — `cause: 'unknown'` carries `degraded: false`. Running it, rather
  // than reading it, is what produced the three-way classification this now uses.
  const priorSticky = session.referencesStickyDegraded;
  if (pinsStickyDegraded(evidence.cause)) {
    // `since` tracks the FIRST degrade in an unbroken degraded streak (so it can
    // measure how long the session has been degraded), not the most recent call.
    // Preserve it across same-streak calls; only refresh cause.
    const since = (priorSticky && priorSticky.since) ? priorSticky.since : Date.now();
    session.referencesStickyDegraded = { cause: evidence.cause, since };
  } else if (evidence.ready && (evidence.exhaustive || classifyCause(evidence.cause) === 'standing')) {
    // Recovery is judged on the TRANSIENT condition clearing. Requiring `exhaustive` here would
    // mean no session can ever recover now that the grant is withheld by a standing cause —
    // the same "unreachable field" trap as raising the coverage bar without a route back.
    if (priorSticky) {
      evidence.previouslyDegraded = priorSticky.cause;
      evidence.warnings = [
        ...evidence.warnings,
        `session recovered from prior ${priorSticky.cause}; earlier absence claims in this session may have been unsafe`
      ];
    }
    session.referencesStickyDegraded = null;
  } else if (priorSticky) {
    evidence.previouslyDegraded = priorSticky.cause;
    evidence.warnings = [
      ...evidence.warnings,
      `session previously saw ${priorSticky.cause} — verify before absence claims (sticky until ready+exhaustive)`
    ];
  }

  return markNoValueAdded({
    status: 'ok',
    freshness,
    result_state: resultState,
    warmedFiles: batch.length,
    // COMPAT ARRAY, DEDUPLICATED. `references` predates the
    // referenceLocations/definitionLocations split and is kept so existing callers
    // do not break. Field measurement (the field test, 2026-07-30): it was BYTE-IDENTICAL
    // to referenceLocations in 4 of 4 responses, doubling every payload for zero
    // information — and payload size is a real cost for an agent, not a cosmetic one.
    //
    // When the two are identical there is nothing to preserve, so emit the compat
    // key as a reference to the same array (callers reading either field get the
    // same data, and the serialized response carries it once). When they genuinely
    // differ — a server that returned the declaration among refs — the full array is
    // still emitted, because that is the case the compat field exists for.
    references: allRefs.length === callsiteLocations.length ? callsiteLocations : allRefs,
    referenceLocations: callsiteLocations, // non-declaration callsites
    definitionLocations,                   // the symbol's declaration/definition site(s)
    // 'split_from_references' (server returned the decl among refs) |
    // 'definition_request' (resolved via textDocument/definition — the normal case,
    // since we ask for references with includeDeclaration=false) | 'none'.
    definitionSource,
    evidence,                              // Plan #14 contract — read this for absence claims
    telemetry: {
      operation: 'references', references: allRefs.length, callsites: callsiteLocations.length,
      definitions: definitionLocations.length, warmedFiles: batch.length, latencyMs: latencyMs(startedAt), freshness,
      prewarmFiles: prewarm.addedFiles, prewarmCap: prewarm.stats.cap,
      prewarmSkipped: prewarm.stats.skipped, prewarmSource: prewarm.stats.source
    }
  });
}

/** Definitions for a symbol at a position. Pass warmupFiles[] for cross-TU resolution. */
export async function codeIntelDefinitions({ repoRoot, language, file, line, col, warmupFiles = [], onlyNamedOpen = false, warmupMs, prewarmCap, waitForReadyMs = 0, spawn }) {
  const startedAt = Date.now();
  if (!repoRoot || !file || !line) return errorResponse('invalid_request', 'repoRoot, file and line are all required — pass file (repo-relative) and line (1-based)');
  const lang = liveLanguageFor({ language, file });
  if (!lang) return errorResponse('language_unsupported', unmappedFileMessage(file));
  let session;
  try { session = await getLiveSession({ language: lang, projectRoot: repoRoot, spawn }); }
  catch (err) { return errorResponse(err.code || 'internal_error', err.message); }
  const prewarm = planAutoPrewarm(session, file, warmupFiles, prewarmCap);
  const callerProvided = Array.isArray(warmupFiles) ? warmupFiles.filter(f => f && f !== file) : [];
  const batch = [file, ...callerProvided, ...prewarm.addedFiles.filter(f => f !== file && !callerProvided.includes(f))];
  await batchWarmup(session, batch, warmupMs);
  if (onlyNamedOpen) await closeOtherFiles(session, batch);
  const freshness = await awaitFreshness(session, waitForReadyMs);
  const uri = await openIfNeeded(session, file);
  const pos = { line: line - 1, character: (col || 1) - 1 };
  const defs = await session.client.definition(uri, pos);
  const list = Array.isArray(defs) ? defs : (defs ? [defs] : []);
  const definitions = list.filter(d => d?.uri).map(d => ({ file: uriToRel(d.uri, repoRoot), range: rangeFromLsp(d.range), provenance: liveProvenanceFor(session.language), confidence: 'high' }));
  // Same fail-closed coverage input the references path uses (P0-2). Best-effort:
  // a failed probe yields complete:false, which under-claims rather than over-claims.
  let defCoverage = null;
  try { defCoverage = computeCoverage({ language: lang, projectRoot: repoRoot, file }); }
  catch { defCoverage = { complete: false, partial: true, kind: 'unknown', reason: 'coverage detection failed — treating as partial (fail-closed)' }; }
  const evidence = buildDefinitionsEvidence({ freshness, defCount: definitions.length, coverage: defCoverage });
  return markNoValueAdded({
    status: 'ok',
    freshness,
    warmedFiles: batch.length,
    definitions,
    evidence,  // Plan #14 contract — exhaustive:true means trustworthy "this is THE definition"
    telemetry: {
      operation: 'definitions', definitions: definitions.length, warmedFiles: batch.length,
      latencyMs: latencyMs(startedAt), freshness,
      prewarmFiles: prewarm.addedFiles, prewarmCap: prewarm.stats.cap,
      prewarmSkipped: prewarm.stats.skipped, prewarmSource: prewarm.stats.source
    }
  });
}

/** Hover (type + docstring) at a position. Pass warmupFiles[] when the symbol is declared in another TU. */
export async function codeIntelHover({ repoRoot, language, file, line, col, warmupFiles = [], warmupMs, prewarmCap, waitForReadyMs = 0, spawn }) {
  const startedAt = Date.now();
  if (!repoRoot || !file || !line) return errorResponse('invalid_request', 'repoRoot, file and line are all required — pass file (repo-relative) and line (1-based)');
  const lang = liveLanguageFor({ language, file });
  if (!lang) return errorResponse('language_unsupported', unmappedFileMessage(file));
  let session;
  try { session = await getLiveSession({ language: lang, projectRoot: repoRoot, spawn }); }
  catch (err) { return errorResponse(err.code || 'internal_error', err.message); }
  const prewarm = planAutoPrewarm(session, file, warmupFiles, prewarmCap);
  const callerProvided = Array.isArray(warmupFiles) ? warmupFiles.filter(f => f && f !== file) : [];
  const batch = [file, ...callerProvided, ...prewarm.addedFiles.filter(f => f !== file && !callerProvided.includes(f))];
  await batchWarmup(session, batch, warmupMs);
  const freshness = await awaitFreshness(session, waitForReadyMs);
  const uri = await openIfNeeded(session, file);
  const pos = { line: line - 1, character: (col || 1) - 1 };
  const hov = await session.client.hover(uri, pos);
  if (!hov) return markNoValueAdded({ status: 'ok', freshness, warmedFiles: batch.length, hover: null, telemetry: { operation: 'hover', hover: 0, warmedFiles: batch.length, latencyMs: latencyMs(startedAt), freshness } });
  const content = typeof hov.contents === 'string' ? hov.contents : (hov.contents?.value ?? '');
  return { status: 'ok', freshness, warmedFiles: batch.length, hover: { content, range: rangeFromLsp(hov.range), provenance: liveProvenanceFor(session.language), confidence: 'high' }, telemetry: { operation: 'hover', hover: 1, warmedFiles: batch.length, latencyMs: latencyMs(startedAt), freshness } };
}

/** Symbol outline for one file. */
export async function codeIntelSymbols({ repoRoot, language, file, spawn }) {
  if (!repoRoot || !file) return errorResponse('invalid_request', 'repoRoot and file are required — file must be repo-relative');
  const lang = liveLanguageFor({ language, file });
  if (!lang) return errorResponse('language_unsupported', unmappedFileMessage(file));
  let session;
  try { session = await getLiveSession({ language: lang, projectRoot: repoRoot, spawn }); }
  catch (err) { return errorResponse(err.code || 'internal_error', err.message); }
  const uri = await openIfNeeded(session, file);
  const syms = (await session.client.documentSymbol(uri)) || [];
  return {
    status: 'ok',
    file,
    symbols: syms.map(s => ({ name: s.name, kind: s.kind, range: rangeFromLsp(s.range), selectionRange: rangeFromLsp(s.selectionRange || s.range) }))
  };
}
