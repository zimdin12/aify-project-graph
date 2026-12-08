// Shared symbol resolution helper that handles class-qualified input.
//
// Problem this solves: verbs store labels as the bare identifier
// (`setGravAxis`), but agents — especially on C++ — naturally ask for the
// qualified form (`GpuSimFramework::setGravAxis`, `Class.method`).
// Without normalization, graph_impact/graph_change_plan/graph_path all
// return NO MATCH on the qualified form. The echoes manager's 6-agent
// CC lean-half 2×2 (2026-04-21) measured 0-of-5 useful graph calls
// because every attempt used the qualified C++ shape.
//
// Resolution order:
//   1. Exact label match (most common, fastest).
//   2. If symbol contains `::` or `.` and step 1 is empty, split on the
//      separator and try the last component as label. If the parent
//      component looks like a class name, prefer rows whose `extra.qname`
//      starts with that parent (disambiguates same-named methods across
//      classes).
//
// Returns the row array (possibly empty) the same shape a direct
// `WHERE label = $label` query would return.

// The SAME derivation ingest used to build the module label, imported rather than reimplemented —
// a second copy here would drift from the one that produced the stored qnames.
import { moduleNameForPath } from '../../ingest/extractors/generic.js';
// Parameter-list identity: the discriminator that separates an overload set from one symbol.
import { paramListSubKeys } from '../param-signature.js';
// Caller sets for the ambiguous refusal — opt-in, see the callerSetsFrom note below.
import { summarizeCallersFor, renderCallerSummary } from '../candidate-callers.js';
// The same path-to-language and language-to-family maps ingest used, so "is this row C/C++" is derived, not listed.
import { getLanguageConfig, hasLanguageConfig } from '../../ingest/languages/index.js';
import { languageFamily } from '../../ingest/resolver.js';

const QUALIFIER_RE = /::|\./;

export function splitQualifiedSymbol(symbol) {
  if (typeof symbol !== 'string' || !symbol) return { parent: '', name: symbol };
  // Prefer the rightmost separator so `A::B::method` gives parent=`B`.
  const lastCxx = symbol.lastIndexOf('::');
  const lastDot = symbol.lastIndexOf('.');
  const idx = Math.max(lastCxx, lastDot);
  if (idx === -1) return { parent: '', name: symbol };
  const sepLen = lastCxx > lastDot ? 2 : 1;
  return {
    parent: symbol.slice(0, idx),
    name: symbol.slice(idx + sepLen),
  };
}

function stripTemplateArgs(value) {
  let depth = 0;
  let out = '';
  for (const ch of value) {
    if (ch === '<') {
      depth += 1;
      continue;
    }
    if (ch === '>') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) out += ch;
  }
  return out;
}

function normalizeQualifiedPart(value) {
  if (typeof value !== 'string') return '';
  const stripped = stripTemplateArgs(value.trim());
  const pieces = stripped.split(/::|\./).map((part) => part.trim()).filter(Boolean);
  return pieces.at(-1) ?? '';
}

function normalizeQname(qname) {
  return String(qname || '')
    .split('.')
    .map(normalizeQualifiedPart)
    .filter(Boolean);
}

function preferConcrete(rows) {
  const concrete = rows.filter((row) => row.type !== 'External');
  return concrete.length > 0 ? concrete : rows;
}

function parseExtra(row) {
  if (!row) return {};
  if (typeof row.extra === 'string') {
    try {
      return JSON.parse(row.extra);
    } catch {
      return {};
    }
  }
  return row.extra ?? {};
}

// ⛔ THE C++ DECL/DEF PAIR DID NOT SHARE A KEY, AND THIS FILE CLAIMED IT DID.
//
// The two qnames are built by different rules in the extractor. An out-of-line definition
// (`void Widget::render() {}` inside `namespace alpha`) takes its parent from the qualifier AS
// WRITTEN — scope-relative, so lexicalScope composes onto it and no module label appears:
//     src/widgets.cpp  ->  alpha.Widget.render
// The in-class declaration has no written qualifier, so the parent is the Class node's ABSOLUTE
// qname, which already carries the module label mid-string where the anti-double-prefix
// `startsWith` guard cannot see it:
//     src/widgets.h    ->  src.widgets.alpha.Widget.render
// One entity, two keys, so `alpha::Widget::render` returned REFUSED_AMBIGUOUS with
// selectedTargets=0 and no caller set could render even with a perfect edge layer.
//
// ⛔ AND THE OBVIOUS REPAIR IS WRONG. Dropping the module prefix unconditionally MERGES genuinely
// distinct symbols: in JavaScript `src.alpha.Widget.render` and `src.beta.Widget.render` are two
// real classes differing ONLY by module. Where a language has no namespaces the module prefix is
// the sole discriminator — load-bearing there, redundant in C++, so the rule cannot be global.
//
// ⇒ Strip only for rows carrying REAL namespace qualification (`extra.lexical_scope`, which only
// C++ declares), and only when the prefix ACTUALLY matches the module derived from that row's own
// file path by the same function ingest used. A language that overrides its module label (PHP, via
// moduleFromAst) simply will not match and nothing is stripped — fail-safe, not "true today".
// In C++ the namespace-qualified name IS the identity, so two headers declaring `n::C::m` are the
// same entity or an ODR violation; merging them is correct, not lossy.
//
// ⛔ AND OUTSIDE ANY NAMESPACE THE SAME PAIR STILL SPLIT (#26). `lexical_scope` is absent when no namespace encloses
// the class, so `void Window::resize(int)` in window.cpp (`Window.resize`) and its declaration in window.h
// (`src.window.Window.resize`) stayed two identities: graph_callers refused them as "DISTINCT definitions" and offered
// a qualified retry that matched both again. A C/C++ class member's identity is `Class.member` either way, and the
// out-of-line definition's key never carried a module prefix, so the declaration's is dropped to match. Same-named
// classes in two directories then share a key, as their out-of-line definitions already did.
//
// ⛔ A MEMBER'S KEY KEEPS ITS CLASS. A class often shares its file's name, so the module prefix of
// engine/alpha/ChunkManager.cpp is `engine.alpha.ChunkManager`; stripping it from a qname that does not repeat the class
// left a bare `setVoxel`, and every class's `setVoxel` merged into one. A member strips only when `Class.member` survives.
//
// Returns how many qname segments the strip must leave: 0 means never strip.
function segmentsTheStripMustKeep(row, extra) {
  const scope = extra?.lexical_scope;
  if (Array.isArray(scope) && scope.length > 0) return 1;
  if (row?.type !== 'Method' || !extra?.parent_class || !hasLanguageConfig(String(row.file_path ?? ''))) return 0;
  return languageFamily(getLanguageConfig(String(row.file_path)).language) === 'c_cpp' ? 2 : 0;
}

function stripModulePrefix(qparts, row, extra) {
  const keep = segmentsTheStripMustKeep(row, extra);
  if (keep === 0 || !row?.file_path) return qparts;
  const moduleParts = normalizeQname(moduleNameForPath(String(row.file_path)));
  if (moduleParts.length === 0 || qparts.length - moduleParts.length < keep) return qparts;
  for (let i = 0; i < moduleParts.length; i += 1) {
    if (qparts[i] !== moduleParts[i]) return qparts; // no prefix match — leave it alone
  }
  return qparts.slice(moduleParts.length);
}

// Exported ONLY so an instrument can group rows with the SAME function the product uses. A second
// copy in a measurement script would be the parallel-list defect: it would drift from this one and
// then measure its own drift. Nothing in production imports it.
export function canonicalSymbolKey(row) {
  const extra = parseExtra(row);
  const qparts = stripModulePrefix(normalizeQname(extra?.qname ?? ''), row, extra);
  if (qparts.length > 0) return `${row.type ?? 'Symbol'}:${qparts.join('.')}`;

  const parentClass = normalizeQualifiedPart(extra?.parent_class ?? '');
  if (parentClass) return `${row.type ?? 'Symbol'}:${parentClass}.${row.label ?? ''}`;

  return `${row.type ?? 'Symbol'}:${row.label ?? ''}:${row.file_path ?? ''}`;
}

function displaySymbolCandidate(row) {
  const extra = parseExtra(row);
  const qparts = normalizeQname(extra?.qname ?? '');
  if (qparts.length > 0) return qparts.join('::');

  const parentClass = normalizeQualifiedPart(extra?.parent_class ?? '');
  if (parentClass) return `${parentClass}::${row.label}`;

  return row.label ?? '(unknown)';
}

function candidateSortKey(a, b) {
  const confidenceDelta = (b.confidence ?? 0) - (a.confidence ?? 0);
  if (confidenceDelta !== 0) return confidenceDelta;
  const fileDelta = (a.file_path ?? '').localeCompare(b.file_path ?? '');
  if (fileDelta !== 0) return fileDelta;
  return (a.start_line ?? 0) - (b.start_line ?? 0);
}

// ⛔ THE COUNT IN THIS MESSAGE WAS THE RETRIEVAL LIMIT AGAIN — third instance of one class.
//
// review, hermes session, with 60 definitions: "AMBIGUOUS MATCH … 50 concrete candidates
// found". `rows` is the page resolveSymbol returned, and that query ends LIMIT 50, so
// `groups.size` counts identities among the FIRST FIFTY and reports it as the population.
//
// ★ This is the path I moved the contract ONTO after deleting the dead structured fields,
// so the replacement reproduced the very defect it replaced. The class survives being
// fixed because each fix lands one layer away from where the cap actually is.
//
// ⇒ `rowsTotal` is the uncapped COUNT of matching rows. Grouping is only possible over
// what was retrieved, so the honest statement is NOT a corrected number — it is a stated
// uncertainty: at least G identities among 50 of 60 rows, population not established.
// Inventing a group count for rows nobody grouped would be the same lie in the other
// direction.
// ★ `callerSetsFrom` IS OPT-IN, AND THAT IS THE DESIGN, NOT AN OVERSIGHT.
// A caller set is the answer for `graph_callers`; for `graph_trace` or `graph_impact` it is noise
// attached to a question nobody asked, paid for with a query per candidate. So the db handle is
// passed by the ONE verb whose refusal is about callers, and every other call site is byte-for-byte
// unchanged.
//
// ⚠ THIS SAID "Six verbs share this refusal" AND THE COUNT HAD DRIFTED TO 8 (measured 2026-09-02):
// callees, change_plan, consequences, neighbors, path and preflight call this directly, and callers
// and impact reach it through `target_rollup.js`. A hardcoded count in a comment is a defect with a
// delay on it, and a reader trusting "six" would under-scope a change to shared refusal text. The
// enumeration that is CHECKED lives in `tests/unit/query/ambiguous-symbol-guards.test.js`, which
// exercises all eight; derive the set from the callers of this function, never from this comment.
export function buildAmbiguousMatchMessage(symbol, rows, limit = 5, rowsTotal = null, { callerSetsFrom = null } = {}) {
  if (!symbol) return null;

  const concrete = preferConcrete(rows);
  if (concrete.length <= 1) return null;

  // Group by canonical definition identity (qname / parent-class+label / file).
  // The C++ decl/def split shares a canonical key → one group → not ambiguous. Genuinely
  // distinct definitions (e.g. `Foo::bar` living in two namespaces) form separate groups.
  //
  // ⛔ AN OVERLOAD SET IS NOT ONE IDENTITY, AND FOR A LONG TIME THIS TREATED IT AS ONE.
  // `canonicalSymbolKey` groups by qname, and overloads share a qname. So `alpha::clamp(int)`
  // and `alpha::clamp(double)` produced ONE group, `graph_callers clamp` returned NO CALLERS
  // with zero candidates, and an agent was answered as though a single symbol existed. That is
  // the M1 defect class in its worst form — not a refusal an agent can act on, but a false
  // SPECIFIC answer it cannot tell from a true one.
  //
  // Two passes, because a group cannot be subdivided by a property of members that were already
  // thrown away: the old single loop kept one representative per key and discarded the rest.
  const buckets = new Map();
  for (const row of concrete) {
    const key = canonicalSymbolKey(row);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }

  const groups = new Map();
  // ⛔ SPLITTING WITHOUT SAYING WHY PRODUCES A DEAD END, WHICH IS WHAT M1 EXISTS TO REMOVE.
  // The first version of this change made `clamp` refuse with two candidates that RENDERED
  // IDENTICALLY — same qualified name, same file, differing only by line — while `alpha::clamp`
  // refused too. So the retry hint said "add more namespace qualification" when no qualification
  // in the language could have separated them. A refusal an agent cannot act on is barely better
  // than the false-specific answer it replaced. This carries the discriminator into the display.
  const paramSuffixByRow = new Map();
  const keep = (key, row) => {
    const existing = groups.get(key);
    if (existing && (existing.confidence ?? 0) >= (row.confidence ?? 0)) return;
    groups.set(key, row);
  };
  for (const [key, members] of buckets) {
    // Returns null unless EVERY member states its parameters and they actually differ, so a
    // group is never split on missing information — see param-signature.js for the measured
    // reason that guard exists.
    const subKeys = paramListSubKeys(members.map((row) => parseExtra(row)?.signature));
    if (!subKeys) {
      for (const row of members) keep(key, row);
      continue;
    }
    members.forEach((row, i) => {
      paramSuffixByRow.set(row, subKeys[i]);
      keep(`${key}${subKeys[i]}`, row);
    });
  }

  if (groups.size <= 1) return null;

  // C6 fix: do NOT blanket-skip qualified symbols. The old guard returned early
  // whenever the input contained `::`/`.`, assuming the qualifier disambiguated
  // — but a class-qualified name can STILL resolve to multiple distinct
  // definitions (same class name in two namespaces, suffix-matched qnames).
  // Skipping the guard there let graph_impact/graph_callers silently UNION every
  // matching definition's blast radius (overstated impact, dishonest trust
  // banner). We now flag whenever >1 distinct definition survives, regardless of
  // qualification, and tailor the retry hint: if the caller already qualified,
  // tell them class-qualification was not enough — narrow harder.
  const qualified = QUALIFIER_RE.test(symbol);
  const shown = [...groups.values()].sort(candidateSortKey).slice(0, limit);

  // ⛔ M1'S ACTUAL STOP CONDITION: "the refusal is a DEAD END; make it return the qualified
  // candidates WITH their caller sets." Listing names and locations left an agent to issue one
  // follow-up call per candidate just to learn which one it meant — the plan recorded this as
  // shipped because the FIXTURES proved the sets were disjoint, which is a different claim.
  //
  // Bounded on both axes: at most `limit` candidates are ever shown, and each summary names at
  // most three callers. That is the same bullet's other requirement — high-cardinality names must
  // narrow rather than multiplying N x 100 edge fetches into an output wall.
  let callerSets = null;
  // ⛔ A SWALLOWED FAILURE IS NOT THE SAME AS NOT ASKING, AND A MUTANT PROVED IT.
  // The first version caught lookup errors and said nothing. Mutant E-7 (`callerSetsFrom || true`,
  // making enrichment always-on for all six verbs) then SURVIVED: with no db handle every lookup
  // threw, the catch ate it, and the output was byte-identical to the opt-out path. So the test
  // could not tell "did not ask" from "asked and failed" — and in production a refactor that broke
  // the query would silently drop caller sets from every refusal with nothing to show for it.
  // Recording the failure makes the difference observable in both places at once.
  let callerSetsFailed = false;
  if (callerSetsFrom) {
    callerSets = new Map();
    for (const row of shown) {
      if (row?.id == null) continue;
      try {
        callerSets.set(row, renderCallerSummary(summarizeCallersFor(callerSetsFrom, row.id)));
      } catch {
        // A refusal that cannot be rendered is worse than one without caller sets, so the listing
        // still stands — but it stands WITH a note saying a part of it is missing.
        callerSetsFailed = true;
      }
    }
  }

  const candidates = shown.map((row) => {
    const head = `- ${displaySymbolCandidate(row)}${paramSuffixByRow.get(row) ?? ''} ${row.file_path}:${row.start_line ?? 0}`;
    const summary = callerSets?.get(row);
    return summary ? `${head}\n    -> ${summary}` : head;
  });
  // An overload set is the one ambiguity that MORE QUALIFICATION CANNOT RESOLVE, so it needs its
  // own hint rather than the generic "narrow harder" — which would send an agent round a loop it
  // cannot exit.
  const overloaded = shown.some((row) => paramSuffixByRow.has(row));

  // ★ AMBIGUITY ACROSS LANGUAGES IS A FINDING, NOT A FAILURE TO DISAMBIGUATE.
  //
  // When the candidates span different LANGUAGES, "this symbol exists twice, in two
  // languages, with nothing linking them" is frequently the answer the caller
  // actually wanted — and we were modelling it as an error, printing it as a
  // refusal, and then answering the qualified retry without ever mentioning the twin
  // we had just listed.
  //
  // Measured (the field test, 2026-07-31). Asked what shader code must change in lockstep
  // with a C++ header, graph_consequences returned exactly the two candidates —
  // worldbuf.glsl:243 and CylindricalPosition.h:110 — as an AMBIGUOUS MATCH error.
  // That pair WAS the answer. He found the real bug by hand: the GLSL copy hardcodes
  // 32.0 where C++ uses CHUNK_SIZE, so changing the constant silently desyncs the GPU.
  //
  // His framing, which is why this is worth fixing rather than tuning: the filler
  // suggestion manufactured a signal that was not there; this DISCARDS a signal that
  // is. Both are framing bugs, not data bugs — the data was right both times.
  const languages = new Set(
    [...groups.values()].map((r) => String(r.language || '').toLowerCase()).filter(Boolean),
  );
  const crossLanguage = languages.size > 1;

  const retryHint = overloaded
    ? 'These are an OVERLOAD SET — same qualified name, DIFFERENT PARAMETER TYPES (shown in parentheses). No amount of namespace qualification separates them, so do NOT retry with a longer name. Scope to one definition with file= plus the line shown above, or use code_intel_references at that position for per-symbol evidence.'
    : qualified
      ? 'These are DISTINCT definitions (same name, different namespace/file) — class qualification did not disambiguate. Add more namespace qualification (Namespace::Class::method) or query one file to avoid overstating impact.'
      // ⛔ "or use a file-specific query" WAS A REMEDY THAT CANNOT CHANGE THE ANSWER. Measured: the
      // target is resolved by `expandClassRollupTargets(db, symbol)`, which never receives `file`;
      // `file` filters the CALLER's path afterwards (callers.js). So `{symbol:'render',
      // file:'src/alpha.js'}` still returns AMBIGUOUS MATCH — verified with the file pointing at the
      // target's own module AND at a caller's.
      //
      // ⚠ THIS IS THE DEFECT CLASS THIS FILE FAMILY ALREADY NAMES, in noMatchMessage: "the remedy
      // must be an action that can change the answer". The ambiguity message was recommending the
      // one thing that provably cannot resolve the ambiguity it reports.
      //
      // ⇒ Point at the candidates printed directly above instead. Measured usable as input in all
      // four spellings — `src::alpha::render`, `src.alpha.render`, `alpha::render`, `alpha.render`
      // all resolve — so this is an action, not a restatement of the question.
      : 'Retry with one of the qualified names listed above — they resolve as shown. `file=` filters'
        + ' which CALLERS are listed, not which definition is meant, so it cannot disambiguate this.';

  const crossLanguageNote = crossLanguage
    ? [
      '',
      `★ CROSS-LANGUAGE DUPLICATE — this name is defined in ${languages.size} languages (${[...languages].join(', ')}).`,
      'That is usually a FINDING rather than a disambiguation problem: the same logic exists twice with no edge',
      // ★ WAS: "and nothing will fail if they drift apart." STATIC TEXT — an
      // unevidenced universal negative about test coverage, printed regardless of
      // whether any test was looked for. the field test asked directly whether it was
      // conditioned on anything; it was not. It happened to be true for the symbol
      // he checked, which is exactly how a static claim survives: it is only ever
      // read next to cases where it holds.
      //
      // What IS established here is the absence of a graph EDGE between the copies.
      // Whether a test would catch the drift is a separate question this function
      // never asked, so it no longer answers it.
      'linking the copies, so a change to one does NOT propagate through the graph. Whether any TEST would catch',
      'the drift is not established here — this checks for an edge, not for coverage; call graph_consequences on',
      'each copy and read tests_adjacent WITH its provenance before assuming either is unguarded.',
      'Check the copies for hardcoded literals that mirror a named constant on the other side — that is where',
      'silent desync lives. If you meant one specific copy, qualify or pass file= to scope the query.',
    ].join('\n')
    : '';

  // ★ THE LIST IS CAPPED. SAY SO — THE ONE THEY WANT MAY BE IN THE MISSING PART.
  //
  // Measured (the field test, echoes, 2026-08-10). `GpuMaterial` printed
  // "16 concrete candidates found:" and then FIVE bullets, all GLSL, and stopped.
  // No "11 more", no truncated flag, no limit. Ground truth by rg: exactly 16
  // definitions — 1 C++ (engine/rendering/GpuMaterialPalette.h:30) and 15 GLSL.
  //
  // The single C++ declaration — the one a caller almost always means — was inside
  // the silent eleven. A reader takes "16 found:" followed by a list as the list,
  // and this one both understated itself and omitted the answer.
  //
  // His framing, and it is the right priority: ranking C++ first is a nice-to-have,
  // disclosing the cap is the CORRECTNESS fix. A ranking tells you the order is
  // unreliable and you must still go looking; a truncation marker tells you the
  // LIST IS INCOMPLETE, which is a different and load-bearing claim.
  //
  // The idiom already exists in this codebase — documents_mentioning_note,
  // co_consumer_files {items,total,truncated,limit}. It was simply never applied
  // here.
  const omitted = groups.size - candidates.length;
  const truncationNote = omitted > 0
    ? `  ⚠ SHOWING ${candidates.length} OF ${groups.size} — ${omitted} candidate(s) omitted. `
      + 'The definition you want may be among them: on a repo with shader or generated '
      + 'mirrors, the sole first-party declaration can fall outside this cap. '
      + `Narrow with file= or a qualified name, or use graph_whereis(symbol="${symbol}") which does not cap the same way and reports its own limit.`
    : '';

  // Retrieval was capped, so the identities below were computed from a PAGE, not from the
  // population. Say that, rather than presenting a page count as a total.
  const retrievalCapped = rowsTotal != null && rowsTotal > rows.length;
  const headline = retrievalCapped
    ? `AMBIGUOUS MATCH for "${symbol}". AT LEAST ${groups.size} concrete candidates, `
      + `identified from ${rows.length} of ${rowsTotal} matching rows — the full ambiguity `
      + 'population is NOT established (retrieval was capped before grouping):'
    : `AMBIGUOUS MATCH for "${symbol}". ${groups.size} concrete candidates found:`;

  // ⛔ ONE CAVEAT FOR THE LISTING, NOT ONE PER CANDIDATE. A per-candidate "0 callers" printed bare
  // would be an absence claim stripped of its trust line — the defect `d17f2a2` fixed from the
  // other side ("a refusal a consumer can read as data is not a refusal"). graph_callers routes
  // every empty result through absence() for exactly that reason, and this enrichment must not
  // become a back door around it.
  //
  // ⚠ The zero clause is CONDITIONAL on a zero actually being shown. Quoting a phrase the listing
  // does not contain trains a reader to skim the caveat, and the absence warning is the half that
  // has to land.
  const anyZero = callerSets ? [...callerSets.values()].some((s) => s.startsWith('0 callers')) : false;
  const callerSetNote = callerSets?.size
    ? '⚠ Caller counts come from the heuristic graph and are a FLOOR, not an exhaustive set.'
      + (anyZero
        ? ' "0 callers in the indexed graph" is a statement about THIS INDEX, not about the repository.'
        : '')
      + ' For a trustworthy absence use code_intel_references (live, per-symbol evidence) or verify with rg.'
    : '';

  // Stated, never silent: a missing caller set must not look like an absent one.
  const callerSetFailureNote = callerSetsFailed
    ? '⚠ Caller sets could not be read for one or more candidates — the candidate list below is '
      + 'unaffected, but any MISSING "->" line means the lookup failed, NOT that the symbol has no callers.'
    : '';

  return [
    headline,
    ...candidates,
    truncationNote,
    callerSetFailureNote,
    callerSetNote,
    retryHint,
    crossLanguageNote,
  ].filter(Boolean).join('\n');
}

// Try an exact label match first, then a class-qualified fallback.
// `typesClause` is the SQL fragment used inside IN (...) — callers pass
// their own set (whereis and preflight include Test, path uses all nodes).
// ⛔ THE RETRIEVAL CAP IS NOT THE POPULATION, AND IT WAS BEING REPORTED AS ONE.
//
// Found by review, hermes session reviewing my own fix for this exact class. I had made
// graph_packet say "showing 3 of N" instead of printing the cap as a total — but N came
// from `resolveSymbol().length`, and every query below is `LIMIT 50`. Their probe: insert
// 60 same-label nodes, ask the packet, get "showing 3 of 50". The number I introduced to
// FIX a cap-as-total defect was itself a cap reported as a total, one level upstream.
//
// ⇒ resolveSymbolWithTotal runs a COUNT over the SAME predicate as the stage that actually
// matched, so the total is the population and the rows stay bounded. The count is skipped
// entirely when the page came back short, which is the common case — a short page IS the
// population, and that is knowable without asking.
//
// `resolveSymbol` keeps its exact signature and behaviour; every existing caller is
// unaffected.
// ⛔ THE NODES OF ONE IDENTITY, FOR A READER ANCHORED AT ONE OF THEM (#26).
//
// A call to a C++ method declared in its class and defined out of it binds to the definition only, so a caller lookup
// anchored at the declaration answered nothing. It widens to the identity instead. "Same identity" is the grouping the
// ambiguity refusal uses: the canonical key, split by parameter list when every member states one, so an overload is
// never pulled in. Same label and type only; a row with no qname keys on its own file and widens to itself.
export function identityNodeIds(db, anchor) {
  const key = canonicalSymbolKey(anchor);
  const same = db.all('SELECT * FROM nodes WHERE label = $label AND type = $type', { label: anchor.label, type: anchor.type })
    .filter((row) => row.id !== anchor.id && canonicalSymbolKey(row) === key);
  const members = [anchor, ...same];
  const subKeys = paramListSubKeys(members.map((row) => parseExtra(row)?.signature));
  return members.filter((_, i) => !subKeys || subKeys[i] === subKeys[0]).map((row) => row.id);
}

export function resolveSymbol(db, symbol, typesClause = null) {
  return resolveSymbolWithTotal(db, symbol, typesClause).rows;
}

const RESOLVE_LIMIT = 50;

// ⛔ AN EXACT TOTAL PAIRED WITH A SAMPLED COMPOSITION IS STILL A CAP REPORTED AS A FINDING.
//
// `resolveFeatureForSymbolCheap` had the UNCAPPED total (via the COUNT below) but computed its
// language census from the 50-row page. review, hermes session's probe: 60 definitions, first
// 50 C++ and last 10 GLSL, produced
//     DEFINED IN ... showing 3 of 60
//     PARSED 60 BY LANGUAGE: cpp 50
// and NO CROSS-LANGUAGE DUPLICATE — the second language existed only beyond the retrieval page,
// so its absence from the sample SUPPRESSED the finding. An exact denominator lending its
// authority to a sampled numerator, and the suppression is worse than the wrong count.
//
// ⇒ This groups over the UNCAPPED predicate. It deliberately covers only the exact-label
// predicate — the first and dominant path in resolveSymbolWithTotal. When the resolver settled
// on a qname or by-name predicate instead, this returns null and the caller must label its
// composition SAMPLED rather than silently reuse a census built from a different population.
export function languageCensusExact(db, symbol, typesClause = null) {
  if (!symbol) return null;
  const typeFilter = typesClause ? `AND type IN (${typesClause})` : '';
  try {
    const rows = db.all(
      `SELECT COALESCE(NULLIF(language, ''), 'unknown') AS lang, COUNT(*) AS n
         FROM nodes WHERE label = $label ${typeFilter}
        GROUP BY lang ORDER BY n DESC`,
      { label: symbol },
    );
    if (!rows.length) return null;
    return rows.map((r) => ({ lang: r.lang, count: r.n }));
  } catch { return null; }
}

export function resolveSymbolWithTotal(db, symbol, typesClause = null) {
  if (!symbol) return { rows: [], total: 0, truncated: false };
  const typeFilter = typesClause ? `AND type IN (${typesClause})` : '';
  // A full page cannot establish the population, so it is the only case that pays for a
  // COUNT. A short page is its own total.
  const settle = (rows, countSql, params) => {
    if (rows.length < RESOLVE_LIMIT) return { rows, total: rows.length, truncated: false };
    const total = db.get(countSql, params)?.n ?? rows.length;
    return { rows, total, truncated: total > rows.length };
  };

  const exact = db.all(
    `SELECT * FROM nodes WHERE label = $label ${typeFilter} LIMIT 50`,
    { label: symbol },
  );
  if (exact.length > 0 || !QUALIFIER_RE.test(symbol)) {
    return settle(exact, `SELECT COUNT(*) AS n FROM nodes WHERE label = $label ${typeFilter}`, { label: symbol });
  }

  const { parent, name } = splitQualifiedSymbol(symbol);
  if (!name) return { rows: exact, total: exact.length, truncated: false };

  const dotted = symbol.replace(/::/g, '.');
  const qnameHits = db.all(
    `SELECT * FROM nodes
     WHERE (
       json_extract(extra, '$.qname') = $qname
       OR json_extract(extra, '$.qname') LIKE $qnameSuffix
     ) ${typeFilter}
     LIMIT 50`,
    { qname: dotted, qnameSuffix: `%.${dotted}` },
  );
  if (qnameHits.length > 0) {
    const settled = settle(qnameHits,
      `SELECT COUNT(*) AS n FROM nodes WHERE (json_extract(extra, '$.qname') = $qname
         OR json_extract(extra, '$.qname') LIKE $qnameSuffix) ${typeFilter}`,
      { qname: dotted, qnameSuffix: `%.${dotted}` });
    return { ...settled, rows: preferConcrete(qnameHits) };
  }

  const byName = db.all(
    `SELECT * FROM nodes WHERE label = $label ${typeFilter} LIMIT 50`,
    { label: name },
  );
  const byNameSettled = settle(byName,
    `SELECT COUNT(*) AS n FROM nodes WHERE label = $label ${typeFilter}`, { label: name });
  if (byName.length === 0 || !parent) return byNameSettled;

  // Disambiguate by parent class when multiple rows share the bare name.
  // Uses both parent_class and qname suffixes, but normalizes template and
  // namespace decoration so `Foo<T>::bar`, `ns::Foo::bar`, and a stripped
  // stored qname still converge on the same method rows.
  const parentBare = normalizeQualifiedPart(parent);
  const matchingParent = byName.filter((row) => {
    try {
      const extra = typeof row.extra === 'string' ? JSON.parse(row.extra) : row.extra;
      const parentClass = normalizeQualifiedPart(extra?.parent_class ?? '');
      if (parentClass && parentClass === parentBare) return true;
      const qparts = normalizeQname(extra?.qname ?? '');
      return qparts.length >= 2 && qparts[qparts.length - 2] === parentBare;
    } catch {
      return false;
    }
  });
  return {
    ...byNameSettled,
    rows: matchingParent.length > 0 ? preferConcrete(matchingParent) : preferConcrete(byName),
  };
}
