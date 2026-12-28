// Structured exact-name definitions, and what the index holds about one function's callers, from the attested index.
import { unreadFilesNote } from '../../mcp/stdio/query/unread-files.js';
import { identityNodeIds } from '../../mcp/stdio/query/verbs/symbol_lookup.js';
import { EXECUTION_FAMILY, CALL_FAMILY, IMPORT_FAMILY, SEARCH_TYPES } from '../../mcp/stdio/storage/taxonomy.js';
import { GraphView, nodeEntry, resolutionOf, SUBGRAPH_HOW } from './provider-subgraph.mjs';
import { readAttestedSnapshot } from './provider-snapshot.mjs';
import { repoRelativeProblem } from './provider-paths.mjs';

/** Each call answered here, and how, in this provider's own words. */
export const LOOKUP_HOW = Object.freeze({
  find: `${SUBGRAPH_HOW}; exact indexed declarations, not repository absence`,
  callers: 'apg live language server over the working tree, for the declaration the index holds at the commit; calls tied to it '
    + 'by name alone are listed apart, unchecked; not repository absence',
});
export const LOOKUP_CALLS = Object.freeze(Object.keys(LOOKUP_HOW));
export const LOOKUP_LIMIT = Object.freeze({ fallback: 100, max: 1000 });
const unsearched = CALL_FAMILY.filter((r) => !EXECUTION_FAMILY.includes(r));
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const refuse = (problem, reasonCode = 'invalid_request') => ({ ok: false, problem, reasonCode });

export function parseLookupArgs(call, args) {
  if (!LOOKUP_CALLS.includes(call)) return refuse('unknown graph lookup');
  if (!object(args)) return refuse('args must be an object');
  const allowed = call === 'callers' ? ['symbol', 'file', 'anchor', 'limit'] : ['symbol', 'file', 'limit'];
  const extra = Object.keys(args).find((key) => !allowed.includes(key));
  if (extra) return refuse(`args.${extra} is not supported by ${call}`);
  const limit = args.limit === undefined ? LOOKUP_LIMIT.fallback : args.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > LOOKUP_LIMIT.max) return refuse(`args.limit must be an integer from 1 to ${LOOKUP_LIMIT.max}`);
  if (args.anchor !== undefined) {
    const a = args.anchor;
    if (args.symbol !== undefined || args.file !== undefined) return refuse('give args.anchor or args.symbol with optional args.file, not both');
    if (!object(a) || a.kind !== 'symbol' || typeof a.name !== 'string' || a.name.trim() === '' || repoRelativeProblem(a.path) !== null) {
      return refuse('args.anchor must be a symbol anchor with a repository-relative path and a name');
    }
    if (Object.keys(a).some((key) => !['kind', 'path', 'name'].includes(key))) return refuse('unsupported symbol anchor field');
    return { ok: true, value: { symbol: a.name, file: a.path, qualified: true, limit } };
  }
  if (typeof args.symbol !== 'string' || args.symbol.trim() === '') return refuse('args.symbol must be a non-empty exact name');
  if (args.file !== undefined && repoRelativeProblem(args.file) !== null) return refuse('args.file must be a repository-relative path');
  return { ok: true, value: { symbol: args.symbol, file: args.file ?? null, qualified: false, limit } };
}

/** The shared snapshot remains synchronous; no freshness bootstrap or LSP trust rendering runs here. */
const readIndex = (lookup) => ({ repoRoot, request, head }) => {
  const answer = readAttestedSnapshot({ repoRoot, head, capture: (db) => {
    db.raw.function('provider_repo_relative', (path) => repoRelativeProblem(path) === null ? 1 : 0);
    return lookup(db, request);
  } });
  return answer.reasonCode === 'not_in_index'
    ? { ...answer, problem: answer.problem + unreadFilesNote(repoRoot, request.symbol, head) } : answer;
};

/** The answer to `find`. */
export const readDeclarations = readIndex(findDeclarations);
/** What the index holds for `callers`. provider-callers.mjs has it checked before anything is called a caller. */
export const readIndexedCallers = readIndex(findIndexedCallers);

function declarations(db, request, limit) {
  const params = { name: request.symbol, limit };
  if (request.file !== null) params.file = request.file;
  const where = `(label = $name ${request.qualified ? "OR json_extract(extra, '$.qname') = $name" : ''})
    AND type IN (${SEARCH_TYPES.map((t) => `'${t}'`).join(',')})
    ${request.file === null ? '' : 'AND file_path = $file'}`;
  const { limit: ignored, ...countParams } = params;
  const withheld = db.get(`SELECT count(*) AS n FROM nodes WHERE ${where} AND NOT provider_repo_relative(file_path)`, countParams).n;
  const rows = db.all(`SELECT *, count(*) OVER () AS __population FROM nodes WHERE ${where}
    AND provider_repo_relative(file_path) ORDER BY file_path, start_line, id LIMIT $limit`, params);
  return { rows, withheld };
}

function findDeclarations(db, request) {
  const { rows, withheld } = declarations(db, request, request.limit);
  const view = new GraphView(db, null);
  const matched = rows[0]?.__population ?? 0;
  return { ok: true, value: { definitions: rows.map((r) => nodeEntry(view, r)), matched,
    withheld: { outsideRepository: withheld }, truncated: matched > rows.length, searchedTypes: [...SEARCH_TYPES] } };
}

/** The first edge of each calling function, in the order given. */
function firstPerCaller(edges) {
  const seen = new Set();
  return edges.filter(({ from_id: from }) => !seen.has(from) && seen.add(from));
}

/** The anchor when `callers` takes it as a question. A call outside every function has only its file, and ends the walk. */
export const askable = (anchor) => (parseLookupArgs('callers', { anchor }).ok ? anchor : null);

/**
 * The definition, when two places are one C++ method: declared in its class and defined outside it (`void Motor::start() {}`),
 * with the same class and parameters. Two bodies are two methods, whatever their files are: a function or an unnamed namespace
 * can have a class of the same name for itself.
 */
function definitionOfOne(db, rows) {
  const read = rows.map((row) => ({ row, extra: JSON.parse(row.extra || '{}') }));
  const declared = read.filter(({ extra }) => extra.site_kind === 'declaration');
  const defined = read.filter(({ extra }) => extra.site_kind === 'definition' && extra.written_qualifier?.length > 0);
  if (declared.length !== 1 || defined.length !== 1) return null;
  return identityNodeIds(db, defined[0].row).includes(declared[0].row.id) ? defined[0].row : null;
}

function findIndexedCallers(db, request) {
  // The window count establishes ambiguity even when the requested candidate page has only one row.
  const { rows, withheld: withheldTargets } = declarations(db, request, Math.max(request.limit, 2));
  const population = rows[0]?.__population ?? 0;
  const definition = population === 2 ? definitionOfOne(db, rows) : null;
  const targets = rows.slice(0, request.limit);
  if (population === 0) return refuse(`${request.symbol} has no matching indexed declaration`, 'not_in_index');
  const view = new GraphView(db, null);
  if (population > 1 && !definition) {
    return { ...refuse(`${request.symbol} names ${population} indexed declarations; choose a symbol anchor from the candidates`, 'ambiguous_anchor'),
      candidates: targets.map((t) => nodeEntry(view, t)), matched: population, truncated: population > targets.length };
  }
  const target = definition ?? targets[0];
  // #26: a call to a C++ method declared in its class binds to the out-of-class definition, so an anchor at the
  // declaration asks of every node of that identity, and each calling function is reported once (its strongest edge).
  const identity = identityNodeIds(db, target);
  const ids = Object.fromEntries(identity.map((id, i) => [`t${i}`, id]));
  const where = `e.to_id IN (${identity.map((_, i) => `$t${i}`).join(',')})
    AND e.relation IN (${EXECUTION_FAMILY.map((r) => `'${r}'`).join(',')})`;
  // Where the link is written: usually the calling function's own file, but a route file ties functions of two others.
  // Both must be inside the repository.
  const writtenIn = "coalesce(nullif(e.source_file, ''), n.file_path)";
  const inside = `(provider_repo_relative(n.file_path) AND provider_repo_relative(${writtenIn}))`;
  const withheldCallers = db.get(`SELECT count(*) AS n FROM (SELECT DISTINCT e.from_id, e.relation FROM edges e
    JOIN nodes n ON n.id = e.from_id WHERE ${where} AND NOT ${inside})`, ids).n;
  const edges = db.all(`SELECT e.from_id, e.relation, e.provenance, e.source_line, ${writtenIn} AS __written, n.file_path AS __file, n.label AS __label
    FROM edges e JOIN nodes n ON n.id = e.from_id WHERE ${where} AND ${inside}
    ORDER BY __label, __file, n.start_line, e.from_id, e.source_line`, ids);
  const importers = new Set(db.all(`SELECT DISTINCT i.file_path AS path FROM edges e JOIN nodes i ON i.id = e.from_id JOIN nodes f ON f.id = e.to_id
    WHERE e.relation IN (${IMPORT_FAMILY.map((r) => `'${r}'`).join(',')}) AND f.file_path = $path`, { path: target.file_path }).map(({ path }) => path));
  const to = nodeEntry(view, target);
  // The importer finds a verified caller inside the file the reference is in, so the two are the same file. Held to it here,
  // because a caller's line is shown as a line of its own file.
  const compiled = firstPerCaller(edges.filter((e) => e.provenance === 'LSP_VERIFIED' && e.__written === e.__file));
  // A line is always recorded today; the column's default of 0 means it was not.
  const lineOf = (e) => e.source_line || 1;
  return { ok: true, value: {
    target: to,
    callers: compiled.map((e) => ({ from: nodeEntry(view, view.node(e.from_id)), to, type: e.relation,
      provenance: e.provenance, resolution: resolutionOf(e), confidence: null, line: lineOf(e) })),
    // One link per calling function, most of them resting on a matching name; provider-callers.mjs takes out the confirmed ones.
    links: firstPerCaller(edges).map((e) => ({ fromId: e.from_id, name: e.__label, path: e.__written, line: lineOf(e), imports: importers.has(e.__written),
      anchor: askable(nodeEntry(view, view.node(e.from_id)).anchor) })),
    withheld: { outsideRepository: { targets: withheldTargets, callers: withheldCallers } },
    locationKind: 'caller_declaration', searchedRelations: [...EXECUTION_FAMILY], unsearchedRelations: [...unsearched],
  } };
}
