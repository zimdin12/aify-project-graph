
const ROOT_TYPE_PRIORITY = new Map([
  ['Entrypoint', 0],
  ['Route', 1],
  ['Function', 2],
  ['Method', 3],
  ['Test', 4],
  ['Class', 5],
  ['Interface', 6],
  ['Type', 7],
  ['Variable', 8],
  ['Symbol', 9],
  ['External', 10],
  ['Module', 11],
  ['File', 12],
  ['Document', 13],
  ['Config', 14],
  ['Directory', 15],
  ['Schema', 16],
]);

const EDGE_PRIORITY = new Map([
  ['PASSES_THROUGH', 0],
  ['INVOKES', 1],
  ['CALLS', 2],
  ['TESTS', 3],
  ['REFERENCES', 4],
]);

function rootPriority(type) {
  return ROOT_TYPE_PRIORITY.get(type) ?? 999;
}

function edgePriority(relation) {
  return EDGE_PRIORITY.get(relation) ?? 999;
}

function sortConnections(rows) {
  return [...rows].sort((a, b) => {
    const relationDelta = edgePriority(a.relation) - edgePriority(b.relation);
    if (relationDelta !== 0) return relationDelta;

    const edgeConfidenceDelta = (b.edge_confidence ?? 0) - (a.edge_confidence ?? 0);
    if (edgeConfidenceDelta !== 0) return edgeConfidenceDelta;

    const nodeTypeDelta = rootPriority(a.node_type) - rootPriority(b.node_type);
    if (nodeTypeDelta !== 0) return nodeTypeDelta;

    const nodeConfidenceDelta = (b.node_confidence ?? 0) - (a.node_confidence ?? 0);
    if (nodeConfidenceDelta !== 0) return nodeConfidenceDelta;

    return (a.label ?? '').localeCompare(b.label ?? '');
  });
}

function collectPathNodeIds(path, out = new Set()) {
  if (!path) return out;
  if (path.id) out.add(path.id);
  for (const child of path.children ?? []) {
    collectPathNodeIds(child, out);
  }
  return out;
}

function pruneShadowedChildren(children = []) {
  const kept = [];
  const descendantIds = new Set();

  for (const child of children) {
    if (child.id && descendantIds.has(child.id)) {
      continue;
    }

    kept.push(child);
    collectPathNodeIds(child, descendantIds);
  }

  return kept;
}

export function buildPaths(db, node, {
  direction,
  maxDepth,
  explorationWidth,
  relations,
  visited,
}) {
  const nodeId = node.node_id ?? node.id;
  if (!nodeId || maxDepth <= 0 || visited.has(nodeId)) return null;

  const nextVisited = new Set(visited);
  nextVisited.add(nodeId);

  const result = {
    id: nodeId,
    symbol: node.label,
    file: node.file_path,
    line: node.start_line,
    confidence: node.confidence ?? node.node_confidence ?? 1.0,
    children: [],
  };

  const relFilter = relations.map((_, index) => `$rel${index}`).join(', ');
  const relParams = Object.fromEntries(relations.map((relation, index) => [`rel${index}`, relation]));
  const edges = direction === 'out'
    ? db.all(
        `SELECT n.id AS node_id, n.label, n.type AS node_type, n.file_path, n.start_line,
                n.confidence AS node_confidence, e.relation, e.confidence AS edge_confidence,
                e.provenance AS edge_provenance
         FROM edges e JOIN nodes n ON n.id = e.to_id
         WHERE e.from_id = $id AND e.relation IN (${relFilter})
         ORDER BY e.confidence DESC LIMIT $limit`,
        { id: nodeId, limit: explorationWidth, ...relParams }
      )
    : db.all(
        `SELECT n.id AS node_id, n.label, n.type AS node_type, n.file_path, n.start_line,
                n.confidence AS node_confidence, e.relation, e.confidence AS edge_confidence,
                e.provenance AS edge_provenance
         FROM edges e JOIN nodes n ON n.id = e.from_id
         WHERE e.to_id = $id AND e.relation IN (${relFilter})
         ORDER BY e.confidence DESC LIMIT $limit`,
        { id: nodeId, limit: explorationWidth, ...relParams }
      );

  for (const edge of sortConnections(edges)) {
    const child = buildPaths(db, edge, {
      direction,
      maxDepth: maxDepth - 1,
      explorationWidth,
      relations,
      visited: nextVisited,
    });

    if (child) {
      child.provenance = edge.edge_provenance ?? 'EXTRACTED';
      result.children.push(child);
      continue;
    }

    result.children.push({
      symbol: edge.label,
      file: edge.file_path,
      line: edge.start_line,
      confidence: edge.node_confidence ?? edge.edge_confidence ?? 0.9,
      provenance: edge.edge_provenance ?? 'EXTRACTED',
      children: [],
    });
  }

  result.children = pruneShadowedChildren(result.children);
  return result;
}
