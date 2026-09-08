// DOES A LOW-COVERAGE SPINE REFUSE, OR DOES IT ANSWER?
//
// project-e-manager, reviewing the absence surface, rejected the question I asked (which caveat to cut) and
// put a different one in its place. Quoted verbatim from their reply:
//
//   "LSP SCOPE at 73/627 = 11.6% is not a caveat, it is a CANNOT-ANSWER wearing an answer's
//    clothes. A refusal that shares a channel with a result gets read as a result."
//
// This repository has prior form for exactly that shape: a collection covering 0.6% of the repo
// silenced graph_health's only code-intel warning, recorded in collection-coverage-defect.
//
// ⛔ THE CLAIM UNDER TEST IS ABOUT TWO SURFACES DISAGREEING, NOT ABOUT WHAT AGENTS READ. Whether an
// agent is actually misled by a caveat is the expensive A/B and this probe cannot touch it. What it
// can settle mechanically is narrower and prior to it: on ONE repository state, at ONE instant, does
// `graph_health` deny absence authority while `graph_callers` returns an ANSWER for the same repo?
// If the two disagree, the floor question is live. If they agree, project-e-manager's point does not apply
// to this code and I say so.
//
// PREREGISTERED, before the run:
//   POPULATION   this repository's real graph, as it stands. Symbols drawn from the real registry:
//                (a) symbols with NO incoming edge in EXECUTION_FAMILY — the verb's own relation set
//                (b) one symbol WITH such an edge, as the shape control
//   IDENTITY RULE  the surfaces DISAGREE when, in the same pass, graphCapabilities reports
//                `absenceAuthority: false` for a COVERAGE reason, and graph_callers returns an
//                ANSWER shape ("NO CALLERS") rather than a REFUSAL shape for a symbol in that repo.
//   FINDING SCHEMA {surface, verdict, reason, shape}
//   CLAIM CEILING  ⛔ a disagreement makes the coverage-floor question LIVE. It does not say what the
//                floor should be, does not measure agent behaviour, and does not establish that the
//                caveat is unread. One repo, one tree state, one verb.
//   CONTROLS (same pass)
//     AUTHORITY GRANT   graphCapabilities must be able to return TRUE on complete inputs — otherwise
//                       "false here" is a property of the function, not of this repository.
//     COVERAGE CAUSE    the denial must be for a COVERAGE reason. A denial for `not_indexed` or
//                       `legacy_unattested` would be a different defect wearing this one's clothes.
//     ANSWER SHAPE      graph_callers on a symbol that HAS callers must return a caller list. If it
//                       returns NO CALLERS there, the shape detector is broken and every absence
//                       below is an artifact.
//     REFUSAL DETECTABLE  graph_callers must produce a REFUSAL shape for at least one input. If no
//                       input refuses, the detector cannot tell refusal from answer, and "it never
//                       refuses" would be unfalsifiable rather than measured.
//
// ⚠ AMENDED AFTER THE RUN, AND THE AMENDMENT IS THE RESULT. REFUSAL DETECTABLE could not fire: it
// assumed an UNINDEXED repository is reachable, and it is not — graph_callers indexes on demand. The
// control is replaced, in place and on the record, by a REACHABILITY check with its own positive
// control (see below). The replacement asks the same question over the whole file instead of over
// the inputs I guessed, so it is stronger; it is recorded here because a preregistration edited to
// match its result is worthless unless the edit says what changed and why.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const repoRoot = process.cwd();
const say = (...a) => console.log(...a);

const { graphCapabilities } = await import('../mcp/stdio/query/graph-capabilities.mjs');
const { graphCallers } = await import('../mcp/stdio/query/verbs/callers.js');
const { graphHealth } = await import('../mcp/stdio/query/verbs/health.js');
const { openExistingDb } = await import('../mcp/stdio/storage/db.js');
const { EXECUTION_FAMILY } = await import('../mcp/stdio/storage/taxonomy.js');
const { spineCoverage } = await import('../mcp/stdio/query/lsp-evidence.js');

// ── CONTROL: can the authority flag ever be granted? ────────────────────────────────────────────
// ⛔ THIS CONTROL SILENTLY DIED ON 2026-09-06 AND FAILED IN THE SAFE DIRECTION, WHICH IS WHY
// NOTHING NOTICED. e2056714 added the `lspPopulationAttested` clause to the gate; this list was
// last edited on 2026-09-03 and never gained it, so "complete inputs" stopped being complete. The
// control then read absenceAuthority=false, `controlsOk` went false, and every run since has
// exited 2 with "conclude nothing" — an instrument reporting itself unavailable while looking
// like a probe you could run. The commit that last touched this file is titled "two of my
// instruments lied"; this is the third.
//
// ⚠ COMPLETE MEANS EVERY CLAUSE THE GATE READS. A clause added to the subject and not to the
// control turns a positive control into a permanent failure, and a new clause here must be added
// in both places or this dies the same way again.
const completeInputs = {
  indexed: true, integrity: null, attestation: 'attested', collectionAvailable: true,
  compilerVerifiedEdges: 100, coverage: { complete: true }, collectionCurrent: true,
  languageHasServer: true, lspPopulationAttested: true,
};
const grant = graphCapabilities(completeInputs);
const partial = graphCapabilities({ ...completeInputs, coverage: { complete: false } });
say(`[${grant.absenceAuthority === true ? 'PASS' : 'FAIL'}] AUTHORITY GRANT CONTROL: complete inputs -> absenceAuthority=${grant.absenceAuthority}`);
say(`        partial coverage -> absenceAuthority=${partial.absenceAuthority} reason=${partial.reason}`);
say('');

// ── THE REAL REPOSITORY'S SPINE ─────────────────────────────────────────────────────────────────
const db = openExistingDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
let cov = null;
let orphans = [];
let called = [];
try {
  cov = spineCoverage(db);
  const family = EXECUTION_FAMILY.map((r) => `'${r}'`).join(',');
  orphans = db.all(`
    SELECT n.label FROM nodes n
    WHERE n.type IN ('Function','Method') AND n.label != ''
      AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.to_id = n.id AND e.relation IN (${family}))
    ORDER BY n.label LIMIT 12
  `).map((r) => r.label);
  // The shape control's specimen comes from the same registry, selected on the OPPOSITE property.
  called = db.all(`
    SELECT n.label FROM nodes n
    WHERE n.type IN ('Function','Method') AND n.label != ''
      AND EXISTS (SELECT 1 FROM edges e WHERE e.to_id = n.id AND e.relation IN (${family}))
    ORDER BY n.label LIMIT 3
  `).map((r) => r.label);
} finally { db.close?.(); }

say(`spine coverage on this repository: ${JSON.stringify({
  language: cov?.language ?? null,
  files_processed: cov?.files_processed ?? null,
  files_eligible: cov?.files_eligible ?? null,
})}`);
const pct = (cov?.files_processed !== null && cov?.files_eligible)
  ? (cov.files_processed / cov.files_eligible) * 100 : null;
say(`  = ${pct === null ? 'unknown' : pct.toFixed(1) + '%'} of eligible files carry compiler-verified evidence`);
say('');

// ── SURFACE 1: what graph_health says about absence authority, on this repo ──────────────────────
// ⛔ READ THE FIELD, NOT A RENDERING THAT WAS NEVER PRODUCED. My first version did
// `String(await graphHealth(...))` and searched the result for "absenceAuthority". graphHealth
// returns an OBJECT, so that string was the 15 characters "[object Object]" — the field was absent
// from a rendering that does not exist, and the probe wrote that absence down as GRANTS, the
// permissive answer. Same wrong-carrier error this repo keeps recording: I never asked what the text
// I searched was the text OF.
const health = await graphHealth({ repoRoot });
const caps = health?.capabilities ?? null;
const healthDenies = caps?.absenceAuthority === false;
const COVERAGE_REASONS = ['collection_partial', 'no_collection', 'trust_spine_empty'];
const coverageCause = COVERAGE_REASONS.includes(caps?.reason) ? caps.reason : null;
say('--- SURFACE 1: graph_health');
say(`  absenceAuthority: ${caps?.absenceAuthority ?? '(field missing)'}`);
say(`  reason:           ${caps?.reason ?? '(none)'}`);
say(`  compilerVerifiedEdges: ${caps?.compilerVerifiedEdges ?? '(none)'}`);
say(`  [${caps ? 'PASS' : 'FAIL'}] FIELD PRESENT: capabilities object was actually read`);
say(`  [${healthDenies ? 'DENIES' : 'GRANTS'}] absence authority`);
say(`  [${coverageCause ? 'PASS' : 'FAIL'}] COVERAGE CAUSE CONTROL: denial reason is coverage-related (${coverageCause ?? 'none found'})`);
say('');

// ── SURFACE 2: what graph_callers does for the same repo, same instant ───────────────────────────
// ⛔ SHAPE BY WHAT CAME BACK, NEVER BY WHAT I SELECTED FOR. Selecting a symbol as callerless does not
// make its answer a NO CALLERS answer; measured in the firing-rate probe, only 21 of 40 were.
function shapeOf(text) {
  if (/NO CALLERS/.test(text)) return 'ANSWER:NO CALLERS';
  if (/NO MATCH/.test(text)) return 'ANSWER:NO MATCH';
  if (/AMBIGUOUS MATCH/.test(text)) return 'ANSWER:AMBIGUOUS';
  if (/INSUFFICIENT COVERAGE|CANNOT ANSWER|REFUS/i.test(text)) return 'REFUSAL';
  return 'ANSWER:RESULTS';
}

const shapes = new Map();
for (const symbol of orphans) {
  const s = shapeOf(String(await graphCallers({ repoRoot, symbol })));
  shapes.set(s, (shapes.get(s) ?? 0) + 1);
}
say('--- SURFACE 2: graph_callers on callerless symbols');
for (const [s, n] of shapes) say(`  ${String(n).padStart(3)} x ${s}`);

// CONTROL: a symbol that HAS callers must not come back as an absence.
let answerShapeOk = false;
let controlShape = '(none available)';
if (called.length > 0) {
  controlShape = shapeOf(String(await graphCallers({ repoRoot, symbol: called[0] })));
  answerShapeOk = controlShape === 'ANSWER:RESULTS';
}
say(`  [${answerShapeOk ? 'PASS' : 'FAIL'}] ANSWER SHAPE CONTROL: "${called[0] ?? '-'}" (has callers) -> ${controlShape}`);

// ── IS A REFUSAL REACHABLE AT ALL? ──────────────────────────────────────────────────────────────
// ⛔ THE PREREGISTERED CONTROL COULD NOT FIRE, AND THAT IS THE FINDING, NOT A PASS.
//
// I planned to reach a refusal by querying an UNINDEXED repository. There is no such state to reach:
// graph_callers indexes on demand, and a fresh git repo with one source file answers
// `NO MATCH ... INDEXED SCOPE: 1 file` — it had built an index by the time it replied. My premise was
// wrong, not the verb.
//
// ⇒ So ask the question by CONSTRUCTION instead of by sampling, which is the stronger form: does the
// answer path consult the coverage gate at all? `graph_health` computes `absenceAuthority` and denies
// it on partial coverage. If `callers.js` never reads that gate, no input can make it refuse, and
// "it never refuses" is established over the whole file rather than over the inputs I happened to try.
//
// ⚠ A ZERO NEEDS A POSITIVE CONTROL. The same search must FIND these names in health.js — otherwise
// "absent from callers.js" is a property of my regex, not of the file. This repo has already shipped
// a confident zero that was the instrument failing to look.
const COVERAGE_GATE = /absenceAuthority|graphCapabilities|coverageComplete|collection_partial/;
const callersSrc = readFileSync(join(repoRoot, 'mcp/stdio/query/verbs/callers.js'), 'utf8');
const healthSrc = readFileSync(join(repoRoot, 'mcp/stdio/query/verbs/health.js'), 'utf8');
const gateInCallers = COVERAGE_GATE.test(callersSrc);
const gateInHealth = COVERAGE_GATE.test(healthSrc);
say('--- IS THE COVERAGE GATE REACHABLE FROM THE ANSWER PATH?');
say(`  [${gateInHealth ? 'PASS' : 'FAIL'}] POSITIVE CONTROL: the gate IS found in health.js (${gateInHealth})`);
say(`  graph_callers consults the coverage gate: ${gateInCallers}`);
const refusalReachable = gateInHealth; // the control that licenses reading the zero above
say('');

// ── VERDICT ─────────────────────────────────────────────────────────────────────────────────────
// ⛔ GATE ON EVERY PREREGISTERED CONTROL, NOT THE SUBSET I HAPPENED TO WIRE. The first version
// listed four controls in its header and enforced three: COVERAGE CAUSE was printed as FAIL and the
// verdict rendered anyway — announcing "the surfaces agree" in the same run where a control said the
// measurement was unreadable. A verdict that survives its own failed control is decoration.
const controlsOk = grant.absenceAuthority === true && Boolean(caps)
  && answerShapeOk && refusalReachable && Boolean(coverageCause);
if (!controlsOk) {
  say('⛔ CONTROLS FAILED — conclude nothing about the two surfaces.');
  process.exit(2);
}
const answersDespiteDenial = healthDenies && Boolean(coverageCause) && !gateInCallers
  && [...shapes.keys()].some((s) => s.startsWith('ANSWER:'));
say(answersDespiteDenial
  ? 'VERDICT: ⚠ THE SURFACES DISAGREE. graph_health denies absence authority for a coverage reason,\n'
    + '  and graph_callers answers anyway for symbols in the same repository at the same instant.\n'
    + '  ⛔ THIS DISAGREEMENT WAS RULED CORRECT ON 2026-09-06 (e2056714) AND IS NOT A DEFECT.\n'
    + '  The answer path is unconditionally non-exhaustive by design; it was the GRANT that was\n'
    + '  wrong, and wiring the gate into graph_callers would have let it UPGRADE an absence claim\n'
    + '  — fail-open, in the codebase whose dominant defect class is fail-open. This probe was\n'
    + '  written 2026-09-03, before that ruling, and its original wording called the coverage-floor\n'
    + '  question LIVE. It is not. What this run still shows is the two surfaces, side by side.\n'
    + '  It does not say where any floor is, and it does not measure whether an agent was misled.'
  : 'VERDICT: the surfaces agree on this repository state — project-e-manager\'s point does not apply here.');
process.exitCode = 0;
