import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSchema, SCHEMA_VERSION } from '../../../mcp/stdio/storage/schema.js';
import { ensurePublicationTables } from '../../../mcp/stdio/storage/publication-schema.js';

describe('schema', () => {
  let dir, db;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'apg-schema-'));
    db = new Database(join(dir, 'graph.sqlite'));
  });

  afterEach(() => {
    db.close();
  });

  it('creates nodes and edges tables', () => {
    createSchema(db);
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
    ).all().map(r => r.name);
    expect(tables).toContain('nodes');
    expect(tables).toContain('edges');
  });

  it('is idempotent — second call does not error', () => {
    createSchema(db);
    createSchema(db);
    const count = db.prepare("SELECT count(*) AS c FROM nodes").get().c;
    expect(count).toBe(0);
  });

  it('nodes table has all expected columns', () => {
    createSchema(db);
    const cols = db.prepare("PRAGMA table_info(nodes)").all().map(r => r.name);
    expect(cols).toEqual(expect.arrayContaining([
      'id', 'type', 'label', 'file_path', 'start_line', 'end_line',
      'language', 'confidence', 'structural_fp', 'dependency_fp',
    ]));
  });

  it('edges table has all expected columns', () => {
    createSchema(db);
    const cols = db.prepare("PRAGMA table_info(edges)").all().map(r => r.name);
    expect(cols).toEqual(expect.arrayContaining([
      'from_id', 'to_id', 'relation', 'source_file', 'source_line',
      'confidence', 'provenance', 'extractor',
    ]));
  });

  it('creates indexes on hot query paths', () => {
    createSchema(db);
    const indexes = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'"
    ).all().map(r => r.name);
    expect(indexes).toEqual(expect.arrayContaining([
      'idx_nodes_label',
      'idx_nodes_qname',
      'idx_nodes_file_path',
      'idx_nodes_type',
      'idx_edges_from',
      'idx_edges_to',
      'idx_edges_relation',
    ]));
  });

  it('takes the tables that nothing reads out of a graph that has them, and keeps the graph', () => {
    createSchema(db);
    ensurePublicationTables(db);
    db.exec(`
      CREATE VIRTUAL TABLE nodes_fts USING fts5(id UNINDEXED, label);
      CREATE TRIGGER nodes_fts_after_insert AFTER INSERT ON nodes BEGIN INSERT INTO nodes_fts (id, label) VALUES (new.id, new.label); END;
      CREATE TRIGGER nodes_fts_after_delete AFTER DELETE ON nodes BEGIN DELETE FROM nodes_fts WHERE id = old.id; END;
      CREATE TRIGGER nodes_fts_after_update AFTER UPDATE OF label ON nodes BEGIN DELETE FROM nodes_fts WHERE id = old.id; END;
      CREATE TABLE structural_digest (commit_sha TEXT PRIMARY KEY);
      CREATE TABLE unresolved_refs (id INTEGER PRIMARY KEY, target TEXT, relation TEXT);
      CREATE INDEX unresolved_refs_relation_idx ON unresolved_refs(relation);
      INSERT INTO unresolved_refs (target, relation) VALUES ('gone', 'CALLS');
      INSERT INTO nodes (id, type, label) VALUES ('a', 'Function', 'kept');
      INSERT INTO graph_generation (id, generation, committed_at) VALUES (1, 7, '2026-01-01') ON CONFLICT DO UPDATE SET generation = 7;
    `);
    const retired = () => db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'nodes_fts%' OR name = 'structural_digest' OR name LIKE 'unresolved_refs%'").pluck().all();
    expect(retired(), 'control: the old graph has them').toEqual(expect.arrayContaining(['nodes_fts', 'nodes_fts_after_insert', 'nodes_fts_after_delete', 'nodes_fts_after_update', 'structural_digest', 'unresolved_refs', 'unresolved_refs_relation_idx']));
    createSchema(db);
    expect(retired()).toEqual([]);
    db.exec("INSERT INTO nodes (id, type, label) VALUES ('b', 'Function', 'new')");
    expect(db.prepare('SELECT label FROM nodes ORDER BY id').pluck().all()).toEqual(['kept', 'new']);
    expect(db.prepare('SELECT generation FROM graph_generation').pluck().get()).toBe(7);
  });

  it('exports a numeric SCHEMA_VERSION', () => {
    expect(SCHEMA_VERSION).toBeTypeOf('number');
    expect(SCHEMA_VERSION).toBeGreaterThan(0);
  });
});
