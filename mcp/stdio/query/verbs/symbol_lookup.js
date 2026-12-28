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
// The same path-to-language and language-to-family maps ingest used, so "is this row C/C++" is derived, not listed.
import { getLanguageConfig, hasLanguageConfig } from '../../ingest/languages/index.js';
import { languageFamily } from '../../ingest/resolver.js';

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
