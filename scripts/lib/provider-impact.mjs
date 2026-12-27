// Read possible impact only. The caller owns the watch revision and all authored joins.
import { readFileSync } from 'node:fs';
import { basename, posix } from 'node:path';
import Ajv from 'ajv/dist/2020.js';
import { CODE_NODE_TYPES, IMPACT_FAMILY, IMPORT_FAMILY } from '../../mcp/stdio/storage/taxonomy.js';
import { moduleNameForPath } from '../../mcp/stdio/ingest/extractors/generic.js';
import { GraphView, nodeEntry, resolutionOf } from './provider-subgraph.mjs';
import { repoRelativeProblem } from './provider-paths.mjs';
import { readAttestedSnapshot } from './provider-snapshot.mjs';

export const IMPACT_HOW = 'Possible impact from one read-only index snapshot. A file seeds all indexed declarations, not just changed lines. A link between two files that rests on a name alone is not followed; nameOnly counts them. No path does not prove unaffected.';
const LIMITS = Object.freeze({ depth: 3, visitedNodes: 2000, examinedEdges: 8000, paths: 100, bytes: 262144 });
const schema = JSON.parse(readFileSync(new URL('../../docs/schemas/impact-args.v1.schema.json', import.meta.url), 'utf8'));
const fields = schema.$defs.codeAnchor.properties;
let validate;
const invalid = problem => ({ ok: false, problem, reasonCode: 'invalid_request' });
const size = value => Buffer.byteLength(JSON.stringify(value));

export function parseImpactArgs(args) {
  validate ??= new Ajv({ strict: false, ownProperties: true }).compile(schema);
  if (!args || size(args) > 900000 || !validate(args)) return invalid('Expected one bounded impact batch with complete anchors and rename origins.');
  for (const [entries, key] of [[args.changes, 'changeId'], [args.watches, 'watchId']]) {
    const ids = new Set();
    for (const entry of entries) {
      if (ids.has(entry[key])) return invalid(`Duplicate ${key}`);
      ids.add(entry[key]);
      if (repoRelativeProblem(entry.anchor.path) || (entry.from && repoRelativeProblem(entry.from.path))) {
        return invalid('All impact paths must be repository-relative.');
      }
    }
  }
  return { ok: true, value: args };
}

export function readImpact({ repoRoot, request, head }) {
  if (request.expectedHead !== head) return { ok: false, reasonCode: 'head_mismatch', problem: 'The requested commit is not the checkout HEAD.' };
  const project = basename(repoRoot);
  for (const { anchor, from } of [...request.changes, ...request.watches]) {
    if (anchor.project !== project || (from && from.project !== project)) return invalid('The anchor project does not match the granted checkout.');
  }
  return readAttestedSnapshot({ repoRoot, head, capture: (db, snapshot) => {
    const { stale, generation } = snapshot;
    const value = { watchRevision: request.watchRevision, generation, status: 'unknown', reached: [], unresolved: [], nameOnly: 0, truncated: false, cutBy: [], limits: LIMITS };
    if (!stale) new ImpactBatch(db, value).run(request);
    return { ok: true, value };
  } });
}

const types = new Map(CODE_NODE_TYPES.map(type => [type.toLowerCase(), type]));
const declarations = JSON.stringify(CODE_NODE_TYPES);
// Some calls bind to the module itself. Preserve that endpoint rather than guessing a declaration.
const fileSeeds = JSON.stringify([...CODE_NODE_TYPES, 'Module']);
const relations = JSON.stringify(IMPACT_FAMILY);
const importRelations = JSON.stringify(IMPORT_FAMILY);
const C_FAMILY = new Set(['c', 'cpp']);
/** Where files share a namespace, one uses the types of another without an import. In Go it sees everything in its package. */
const SHARED_TYPES = new Set(['php', 'java']);
const TYPES = JSON.stringify(['Class', 'Interface', 'Type']);
const stem = path => posix.basename(path, posix.extname(path));
const columns = 'id, type, label, file_path, start_line, end_line, extra';

// A file hit is a match on the defining path, not a hop through containment.
// A missing parse witness on an older index is unknown, even if some symbols survived.
class ImpactView extends GraphView {
  constructor(db) {
    super(db, null);
    this.db = db;
    this.files = new Map();
    this.imports = new Map();
    this.namespaces = new Map();
  }

  parsedFile(path) {
    if (!this.files.has(path)) {
      const row = this.db.get(`SELECT ${columns} FROM nodes WHERE file_path=$path AND type='File'`, { path });
      this.files.set(path, row && JSON.parse(row.extra ?? '{}')?.parseComplete === true ? row : null);
    }
    return this.files.get(path);
  }

  resolve(anchor) {
    const { path, kind, name, qname, parentClass } = anchor;
    const unsupported = { reason: 'unsupported' };
    if (Object.keys(anchor).some(k => !Object.hasOwn(fields, k))) return unsupported;
    const file = this.parsedFile(path);
    if (!file) return unsupported;
    if (kind === 'file' || kind === 'module') {
      if (qname || parentClass || name !== posix.basename(path)) return unsupported;
      return { file };
    }
    if (kind !== 'symbol' && !types.has(kind)) return unsupported;
    const matches = this.db.all(`SELECT ${columns} FROM nodes WHERE file_path=$path
      AND type IN (SELECT value FROM json_each($declarations)) AND ($type IS NULL OR type=$type)
      AND (label=$name OR json_extract(extra,'$.qname')=$name)
      AND ($qname IS NULL OR json_extract(extra,'$.qname')=$qname)
      AND ($parent IS NULL OR json_extract(extra,'$.parent_class')=$parent) LIMIT 2`,
    { path, declarations, type: kind === 'symbol' ? null : types.get(kind), name, qname: qname ?? null, parent: parentClass ?? null });
    if (matches.length !== 1) return { reason: matches.length ? 'ambiguous' : 'missing' };
    return { symbol: matches[0] };
  }

  seeds({ file, symbol }, remaining) {
    if (symbol) return [symbol];
    const rows = this.db.all(`SELECT ${columns} FROM nodes WHERE file_path=$path
      AND type IN (SELECT value FROM json_each($declarations)) ORDER BY id LIMIT $limit`,
    { path: file.file_path, declarations: fileSeeds, limit: remaining + 1 });
    return [file, ...rows];
  }

  /** Whether two files are in one namespace. In Java and Go that is the folder, in PHP what both declare. */
  sameNamespace(a, b, language) {
    if (language !== 'php') return posix.dirname(a) === posix.dirname(b);
    return this.declaredNamespace(a) !== null && this.declaredNamespace(a) === this.declaredNamespace(b);
  }

  /**
   * The namespace a PHP file declares, or null when the index cannot tell. Its module is named after the declaration, and
   * after the path where there is none; a name that is the path's own can be either.
   */
  declaredNamespace(path) {
    if (!this.namespaces.has(path)) {
      // The plus sign keeps SQLite on the few nodes of the file. By type it reads every module of the project.
      const { label } = this.db.get("SELECT label FROM nodes WHERE file_path=$path AND +type='Module' ORDER BY start_line LIMIT 1", { path }) ?? {};
      const declared = label !== undefined && label !== moduleNameForPath(path) && label.endsWith(`.${stem(path)}`);
      this.namespaces.set(path, declared ? label.slice(0, -stem(path).length - 1) : null);
    }
    return this.namespaces.get(path);
  }

  /** The files a file imports, and those it takes a type from in its own namespace where that needs no import. */
  importsOf(path) {
    if (!this.imports.has(path)) {
      const used = this.db.all(`SELECT DISTINCT t.file_path AS path, t.language, e.relation IN (SELECT value FROM json_each($importRelations)) AS imported
        FROM nodes f JOIN edges e ON e.from_id=f.id JOIN nodes t ON t.id=e.to_id WHERE f.file_path=$path
        AND (e.relation IN (SELECT value FROM json_each($importRelations)) OR t.type IN (SELECT value FROM json_each($types)))`, { path, importRelations, types: TYPES });
      this.imports.set(path, new Set(used.filter(row => row.imported || (SHARED_TYPES.has(row.language) && this.sameNamespace(row.path, path, row.language))).map(row => row.path)));
    }
    return this.imports.get(path);
  }

  /**
   * Whether importing `header` brings in the declaration of a node that another file defines. That is so in C++ for a header
   * the defining file includes that has its name, or that holds the class of the method. The index has no node for the
   * declaration of a free function, so one defined in a file with another name than its header stays unknown.
   */
  declares(header, { file_path: path, language, extra }) {
    return C_FAMILY.has(language) && this.importsOf(path).has(header) && (stem(header) === stem(path)
      || this.holdsType(header, JSON.parse(extra ?? '{}')?.parent_class));
  }

  holdsType(path, name) {
    return Boolean(name) && this.db.get('SELECT 1 FROM nodes WHERE file_path=$path AND label=$name AND +type IN (SELECT value FROM json_each($types)) LIMIT 1', { path, name, types: TYPES }) !== undefined;
  }

  /**
   * Whether more than a shared name ties a link to its target: a language server, an import of a file that declares it, or
   * a namespace both are in. Without that, `assert.match()` leads to any method of the project called `match`. An override is tied by its class.
   */
  supported({ to_id: to, relation, provenance, written }) {
    if (relation === 'OVERRIDDEN_BY' || resolutionOf({ relation, provenance }) === 'compiler') return true;
    const target = this.db.get(`SELECT ${columns}, language FROM nodes WHERE id=$id`, { id: to });
    const imports = this.importsOf(written);
    return written === target.file_path || imports.has(target.file_path) || [...imports].some(path => this.declares(path, target))
      || (target.language === 'go' && this.sameNamespace(written, target.file_path, 'go'));
  }

  edges(id, remaining) {
    // Reverse dependencies. A dispatch bridge may also be followed from base to override.
    // `written` is the file the link stands in. For a route that is not the calling function's own file.
    return this.db.all(`SELECT from_id, to_id, relation, provenance, 'reverse' AS direction,
        coalesce(nullif(source_file, ''), (SELECT file_path FROM nodes WHERE id=from_id)) AS written
      FROM edges WHERE to_id=$id AND relation IN (SELECT value FROM json_each($relations))
      UNION ALL SELECT from_id, to_id, relation, provenance, 'forward' AS direction, NULL AS written
      FROM edges WHERE from_id=$id AND relation='OVERRIDDEN_BY' LIMIT $limit`,
    { id, relations, limit: remaining + 1 });
  }
}

class ImpactBatch {
  constructor(db, result) {
    this.view = new ImpactView(db);
    this.result = result;
    this.files = new Map();
    this.symbols = new Map();
    this.visits = 0;
    this.examined = 0;
    this.bytes = 2048 + size(result); // Reserve snapshot, framing and all cut reasons.
  }

  cut(reason) {
    this.result.truncated = true;
    if (!this.result.cutBy.includes(reason)) this.result.cutBy.push(reason);
    return false;
  }

  running() {
    return this.result.cutBy.every(reason => reason === 'depth');
  }

  append(list, item) {
    this.bytes += size(item) + 1;
    if (this.bytes > LIMITS.bytes) return this.cut('bytes');
    list.push(item);
    return true;
  }

  run({ watches, changes }) {
    for (const { watchId, anchor } of watches) {
      if (!this.running()) break;
      const { file, symbol, reason } = this.view.resolve(anchor);
      if (reason) {
        this.append(this.result.unresolved, { side: 'watch', id: watchId, reason });
        continue;
      }
      const map = file ? this.files : this.symbols;
      const key = file ? file.file_path : symbol.id;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(watchId);
    }
    for (const { changeId, operation, anchor } of changes) {
      if (!this.running()) break;
      const target = ['deleted','renamed'].includes(operation) ? { reason: operation } : this.view.resolve(anchor);
      if (target.reason) this.append(this.result.unresolved, { side: 'change', id: changeId, reason: target.reason });
      else this.walk(changeId, this.view.seeds(target, LIMITS.visitedNodes - this.visits));
    }
    this.result.status = this.result.truncated || this.result.unresolved.length ? 'partial' : 'bounded';
  }

  record(changeId, path, reported) {
    const last = path.rows.at(-1);
    const watches = [...(this.files.get(last.file_path) ?? []), ...(this.symbols.get(last.id) ?? [])];
    for (const watchId of watches) {
      if (reported.has(watchId)) continue;
      if (this.result.reached.length >= LIMITS.paths) return this.cut('paths');
      const nodes = path.rows.map(row => nodeEntry(this.view, row));
      if (!this.append(this.result.reached, { changeId, watchId, nodes, steps: path.steps })) return false;
      reported.add(watchId);
    }
    return true;
  }

  walk(changeId, seeds) {
    // Each change gets its own visited set so converging callers retain attribution.
    const seen = new Set(), reported = new Set(), queue = [];
    const visit = (row, path) => {
      if (seen.has(row.id)) return true;
      if (this.visits >= LIMITS.visitedNodes) return this.cut('visitedNodes');
      this.visits++;
      seen.add(row.id);
      queue.push(path);
      return this.record(changeId, path, reported);
    };
    for (const seed of seeds) {
      if (!this.running() || !visit(seed, { rows: [seed], steps: [] })) return;
    }
    for (const path of queue) {
      if (!this.running()) return;
      const current = path.rows.at(-1);
      for (const edge of this.view.edges(current.id, LIMITS.examinedEdges - this.examined)) {
        if (this.examined >= LIMITS.examinedEdges) return this.cut('examinedEdges');
        this.examined++;
        if (!this.running()) return;
        const { from_id: from, to_id: to, direction, relation: type, provenance } = edge;
        const id = direction === 'reverse' ? from : to;
        if (seen.has(id)) continue;
        const prior = path.steps.at(-1);
        if (!this.view.supported(edge)) { this.result.nameOnly++; continue; }
        if (type === 'OVERRIDDEN_BY' && prior?.type === type && prior.direction !== direction) continue;
        if (path.steps.length >= LIMITS.depth) { this.cut('depth'); continue; }
        const row = this.view.node(id);
        if (!row || repoRelativeProblem(row.file_path) || !this.view.parsedFile(row.file_path)) continue;
        const step = { from, to, type, provenance: provenance ?? null, resolution: resolutionOf(edge), direction };
        if (!visit(row, { rows: [...path.rows, row], steps: [...path.steps, step] })) return;
      }
    }
  }
}
