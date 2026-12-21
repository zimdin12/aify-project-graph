const INSERT_SQL = `
  INSERT OR IGNORE INTO edges (from_id, to_id, relation, source_file, source_line, confidence, provenance, extractor)
  VALUES ($from_id, $to_id, $relation, $source_file, $source_line, $confidence, $provenance, $extractor)
`;

const CODE_INTEL_OVERRIDE_SQL = `
  UPDATE edges
  SET source_file = $source_file,
      source_line = $source_line,
      confidence = $confidence,
      provenance = $provenance,
      extractor = $extractor
  WHERE from_id = $from_id
    AND to_id = $to_id
    AND relation = $relation
    AND provenance != 'CODE_INTEL'
`;

export function upsertEdge(db, edge) {
  const params = {
    from_id: edge.from_id,
    to_id: edge.to_id,
    relation: edge.relation,
    source_file: edge.source_file ?? '',
    source_line: edge.source_line ?? 0,
    confidence: edge.confidence ?? 1.0,
    provenance: edge.provenance ?? 'EXTRACTED',
    extractor: edge.extractor ?? 'generic',
  };
  const info = db.run(INSERT_SQL, params);
  if (info.changes === 0 && params.provenance === 'CODE_INTEL') {
    db.run(CODE_INTEL_OVERRIDE_SQL, params);
  }
}

export function listEdges(db, filter = {}) {
  const clauses = [];
  const params = {};
  if (filter.from_id) { clauses.push('from_id = $from_id'); params.from_id = filter.from_id; }
  if (filter.to_id) { clauses.push('to_id = $to_id'); params.to_id = filter.to_id; }
  if (filter.relation) { clauses.push('relation = $relation'); params.relation = filter.relation; }
  if (filter.source_file) { clauses.push('source_file = $source_file'); params.source_file = filter.source_file; }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.all(`SELECT * FROM edges ${where}`, params);
}

export function deleteEdgesFrom(db, fromId, relation) {
  if (relation) {
    db.run('DELETE FROM edges WHERE from_id = $from_id AND relation = $relation',
      { from_id: fromId, relation });
  } else {
    db.run('DELETE FROM edges WHERE from_id = $from_id', { from_id: fromId });
  }
}

export function deleteEdgesTo(db, toId, relation) {
  if (relation) {
    db.run('DELETE FROM edges WHERE to_id = $to_id AND relation = $relation',
      { to_id: toId, relation });
  } else {
    db.run('DELETE FROM edges WHERE to_id = $to_id', { to_id: toId });
  }
}

/** Delete the edges read out of a file. `except` names one extractor whose edges are kept. */
export function deleteEdgesByFile(db, sourceFile, { except = null } = {}) {
  db.run('DELETE FROM edges WHERE source_file = $source_file AND ($except IS NULL OR extractor != $except)',
    { source_file: sourceFile, except });
}

export function countEdges(db) {
  return db.get('SELECT count(*) AS count FROM edges').count;
}
