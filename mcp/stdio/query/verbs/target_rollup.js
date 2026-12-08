import { buildAmbiguousMatchMessage, resolveSymbol } from './symbol_lookup.js';

function placeholders(values, prefix) {
  return {
    sql: values.map((_, index) => `$${prefix}${index}`).join(','),
    params: Object.fromEntries(values.map((value, index) => [`${prefix}${index}`, value])),
  };
}

// `withCallerSets` is opt-in and only `graph_callers` passes it: its refusal is the one whose
// subject IS the caller set, so a dead-end list of names is the milestone's named failure there and
// merely noise in graph_impact or graph_trace.
export function expandClassRollupTargets(db, symbol, { withCallerSets = false } = {}) {
  // resolveSymbol handles class-qualified forms (C++ `Class::method`,
  // dotted `Class.method`) by falling back to the bare name and
  // disambiguating via extra.qname when the parent is named. Critical
  // for C++ where agents naturally ask `GpuSimFramework::setGravAxis`.
  const targets = resolveSymbol(db, symbol);
  const ambiguity = buildAmbiguousMatchMessage(symbol, targets, 5, null,
    { callerSetsFrom: withCallerSets ? db : null });
  if (ambiguity) {
    return {
      targets: [],
      targetIds: [],
      rolledUp: false,
      header: '',
      methodIds: [],
      error: ambiguity,
    };
  }
  if (targets.length === 0) {
    return { targets: [], targetIds: [], rolledUp: false, header: '', methodIds: [], error: '' };
  }

  const classTargets = targets.filter((target) => target.type === 'Class');
  if (classTargets.length === 0) {
    return {
      targets,
      targetIds: targets.map((target) => target.id),
      rolledUp: false,
      header: '',
      methodIds: [],
      error: '',
    };
  }

  const classIds = classTargets.map((target) => target.id);
  const { sql, params } = placeholders(classIds, 'class');
  const methods = db.all(
    `SELECT DISTINCT n.id
     FROM edges e
     JOIN nodes n ON n.id = e.to_id
     WHERE e.relation = 'CONTAINS'
       AND e.from_id IN (${sql})
       AND n.type = 'Method'`,
    params,
  );

  const methodIds = methods.map((row) => row.id);
  const targetIds = [...new Set([...classIds, ...methodIds])];
  const methodCount = methodIds.length;
  const classCount = classTargets.length;
  const label = classCount === 1 ? 'Class' : 'Classes';
  const header = `ROLLUP ${label} "${symbol}" across ${methodCount} method${methodCount === 1 ? '' : 's'}`;

  return { targets, targetIds, rolledUp: true, header, methodIds, error: '' };
}

export function collapseCallerEdges(edges, rolledUpSymbol) {
  const grouped = new Map();

  for (const edge of edges) {
    const key = `${edge.from_id}:${edge.depth ?? 1}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        ...edge,
        fan_in: 1,
        to_label: rolledUpSymbol ?? edge.to_label,
      });
      continue;
    }

    existing.fan_in += 1;
    if ((edge.confidence ?? 0) > (existing.confidence ?? 0)) {
      existing.confidence = edge.confidence;
      existing.source_file = edge.source_file;
      existing.source_line = edge.source_line;
    }
  }

  return [...grouped.values()];
}

// ⛔ ONE IDENTITY CAN BE SEVERAL NODES, AND ONE CALLER CAN HAVE AN EDGE TO MORE THAN ONE OF THEM (#26).
//
// A C++ method declared in its class and defined out of it is two nodes. The resolver binds a call to the definition
// only, one edge per call, but clangd can verify the same call against the declaration: an [lsp✓] edge to the
// declaration then sits beside the name-based edge to the definition. Asked about the identity (both nodes as targets),
// those are two rows for one caller. One calling function is one caller here, keeping its strongest row (a
// compiler-verified edge, then the highest confidence). Only rows INTO the identity
// collapse: a function two hops out that calls two different callers is two rows of a walk, not one caller twice.
export function oneRowPerCaller(edges, identityIds) {
  const into = new Set(identityIds);
  const kept = new Map();
  for (const [index, edge] of edges.entries()) {
    const key = into.has(edge.to_id) ? `${edge.from_id}\u0000${edge.relation}` : `row\u0000${index}`;
    const existing = kept.get(key);
    if (!existing || rowStrength(edge) > rowStrength(existing)) kept.set(key, edge);
  }
  return [...kept.values()];
}

function rowStrength(edge) {
  return (edge.provenance === 'LSP_VERIFIED' ? 2 : 0) + (edge.confidence ?? 0);
}
