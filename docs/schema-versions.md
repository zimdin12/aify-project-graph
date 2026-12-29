# Schema Versions

This page explains the `schemaVersion` in `.aify-graph/manifest.json`.

## Scope

`schemaVersion` refers to the SQLite graph schema in `.aify-graph/graph.sqlite` and the freshness manifest that tracks it.

## Current version

- **Current schemaVersion:** `4`

## History

### v1

Introduced the initial SQLite-backed graph storage.

What it included:
- `nodes` and `edges` tables
- base indexes on node label / file path / type
- base indexes on edge source / target / relation
- manifest-backed freshness with `schemaVersion`

Representative commit:
- `976bcf0` — `feat(storage): SQLite schema — nodes + edges tables with indexes`

### v2

No long-lived v2 schema shipped on `main`.

What happened:
- the storage layer evolved between early hardening passes, but the durable on-branch schema history visible in `schema.js` jumps from `v1` to `v3`
- if you only interact with released `main` builds, treat `v2` as an internal stepping stone rather than a migration target

### v3

Expanded lookup quality and edge integrity.

What it introduced:
- `idx_nodes_qname` on `json_extract(extra, '$.qname')`
- unique edge index `idx_edges_unique`
- `idx_edges_source_file`

Representative commit:
- `c231f24` — `perf(resolver): replace in-memory indexes with SQLite-backed lookup`

Later additive extension on top of v3:
- `c6c865a` — added `External` to the node-type set for unresolved-call materialization

### v4

Current storage shape used by the 2026 graph-packet / overlay work.

What it introduced:
- stable support for provenance-aware edges (`EXTRACTED`, `INFERRED`, `AMBIGUOUS`)
- code-intel-compatible provenance extension (`CODE_INTEL`) for compiler/LSP-derived facts
- no new table is required for code-intel imports; they write normal nodes/edges with explicit provenance and extractor names

## Migration behavior

### Graph DB / manifest

When the persisted graph schema is older than the runtime expects:
- the freshness/orchestrator layer detects the mismatch
- the graph is rebuilt into the current schema
- no manual migration command is required

Practical expectation:
- if `schemaVersion` changes, the safe response is usually to delete `.aify-graph/graph.sqlite` and run `node bin/apg.js index <project>`, or letting the next rebuild happen naturally

## Formal schema files

JSON Schema (draft-07) definitions live at:

- `docs/schemas/code-intel-record.v0.2.schema.json` — v0.2 single record (2026-05-09): adds `collectionId`, `symbolId`/`qname`/`signature`/`container`, categorical `confidence`, `result_state`, repo-relative path enforcement
- `docs/schemas/code-intel-collection.v0.2.schema.json` — v0.2 collection envelope (2026-05-09): provider response shape with per-operation status (`ok | partial | not_collected | unsupported`), session/freshness metadata, closed error-code set

These are published for external consumers — CI validators, schema-aware editors, cross-tool integrations. Use them as a reference contract, not a hard gate.

## Operator guidance

- The schema version of a graph is `schemaVersion` in `.aify-graph/manifest.json`.
- If graph output looks stale or inconsistent after an upgrade, delete `.aify-graph/graph.sqlite` and run `node bin/apg.js index <project>`.
