// Regression test for Fix B: IMPORTS refs with path-fragment targets
// (`core/Engine.h` style) should resolve to File nodes whose file_path
// ends with the target. Biggest lever for C++ repos — 63% of unresolved
// refs on echoes were this shape.

import { describe, expect, it } from 'vitest';
import { resolveRefs } from '../../../mcp/stdio/ingest/resolver.js';
import { openDb, openExistingDb } from '../../../mcp/stdio/storage/db.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';

function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'apg-resolver-'));
  const db = openDb(join(dir, 'graph.sqlite'));
  try {
    return fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function insertNode(db, node) {
  db.run(
    `INSERT INTO nodes (id, type, label, file_path, start_line, end_line, language, confidence, extra)
     VALUES ($id, $type, $label, $file_path, $start_line, $end_line, $language, $confidence, $extra)`,
    { start_line: 1, end_line: 1, language: 'cpp', confidence: 1, extra: '{}', ...node }
  );
}

describe('resolver — file-path suffix matching for IMPORTS', () => {
  it('resolves C++ #include "core/Engine.h" to the File node at any depth', () => {
    withTempDb((db) => {
      insertNode(db, { id: 'f-engine', type: 'File', label: 'Engine.h', file_path: 'engine/core/Engine.h' });
      insertNode(db, { id: 'f-caller', type: 'File', label: 'Game.cpp', file_path: 'engine/game/Game.cpp' });

      const { edges, unresolved } = resolveRefs({
        db,
        refs: [{
          from_id: 'f-caller',
          relation: 'IMPORTS',
          target: 'core/Engine.h',
          source_file: 'engine/game/Game.cpp',
          source_line: 3,
          confidence: 0.9,
          extractor: 'cpp',
        }],
      });

      expect(unresolved).toHaveLength(0);
      expect(edges).toHaveLength(1);
      expect(edges[0].to_id).toBe('f-engine');
    });
  });

  it('matches path fragments at the suffix boundary, not anywhere in path', () => {
    withTempDb((db) => {
      // Both files end in Engine.h but only one at the correct suffix.
      insertNode(db, { id: 'f1', type: 'File', label: 'Engine.h', file_path: 'engine/core/Engine.h' });
      insertNode(db, { id: 'f2', type: 'File', label: 'Engine.h', file_path: 'engine/notcore/Engine.h' });
      insertNode(db, { id: 'caller', type: 'File', label: 'x.cpp', file_path: 'engine/x.cpp' });

      const { edges } = resolveRefs({
        db,
        refs: [{
          from_id: 'caller',
          relation: 'IMPORTS',
          target: 'core/Engine.h',
          source_file: 'engine/x.cpp',
          source_line: 1,
          confidence: 0.9,
          extractor: 'cpp',
        }],
      });

      // Both file_paths end with `core/Engine.h` technically — first one
      // ends with `/core/Engine.h`, second ends with `notcore/Engine.h`
      // which does NOT match the `%/core/Engine.h` pattern. We should get
      // only the first.
      expect(edges).toHaveLength(1);
      expect(edges[0].to_id).toBe('f1');
    });
  });

  it('does not apply file-path suffix matching to non-IMPORTS relations', () => {
    withTempDb((db) => {
      // A REFERENCES ref with a slashed target should NOT match a file.
      insertNode(db, { id: 'f1', type: 'File', label: 'Engine.h', file_path: 'engine/core/Engine.h' });
      insertNode(db, { id: 'caller', type: 'File', label: 'x.cpp', file_path: 'engine/x.cpp' });

      const { unresolved, edges } = resolveRefs({
        db,
        refs: [{
          from_id: 'caller',
          relation: 'REFERENCES',
          target: 'core/Engine.h',
          source_file: 'engine/x.cpp',
          source_line: 10,
          confidence: 0.9,
          extractor: 'cpp',
        }],
      });

      // With REFERENCES the file-path suffix path is not taken. The
      // existing resolver may materialize an External or leave unresolved;
      // either way, it must NOT edge to f1.
      for (const e of edges) expect(e.to_id).not.toBe('f1');
    });
  });

  it('resolves deep relative JS import paths after extractor normalization', () => {
    withTempDb((db) => {
      insertNode(db, { id: 'target-file', type: 'File', label: 'target_rollup.js', file_path: 'mcp/stdio/query/verbs/target_rollup.js', language: 'javascript' });
      insertNode(db, { id: 'test-file', type: 'File', label: 'query.test.js', file_path: 'tests/unit/query/query.test.js', language: 'javascript' });

      const { edges, unresolved } = resolveRefs({
        db,
        refs: [{
          from_id: 'test-file',
          relation: 'IMPORTS',
          target: 'mcp/stdio/query/verbs/target_rollup.js',
          source_file: 'tests/unit/query/query.test.js',
          source_line: 16,
          confidence: 0.9,
          extractor: 'javascript',
        }],
      });

      expect(unresolved).toHaveLength(0);
      expect(edges).toHaveLength(1);
      expect(edges[0].to_id).toBe('target-file');
    });
  });
});

describe('the file a C++ include leads to', () => {
  const SOURCES = {
    // Two folders with a same.h each: by name alone, same.cpp fits its own include as well.
    'a/same.h': 'int one();\n',
    'a/same.cpp': '#include "same.h"\nint one() { return 1; }\n',
    'b/same.h': 'int two();\n',
    'b/same.cpp': '#include "same.h"\nint two() { return 2; }\n',
    'b/deep/up.cpp': '#include "../same.h"\nint up() { return two(); }\n',
    // Named by a path that starts at an include folder.
    'app/main.cpp': '#include "lib/only.h"\nint main() { return only(); }\n',
    'src/lib/only.h': 'int only();\n',
    // A compiler looks for this one in the include folders, not beside the file.
    'cfg.h': '#define MODE 1\n',
    'c/cfg.h': '#define MODE 2\n',
    'c/config.cpp': '#include <cfg.h>\nint mode() { return MODE; }\n',
    'c/dotted.cpp': '#include <./cfg.h>\nint dotted() { return MODE; }\n',
    'c/deep/up.cpp': '#include <../cfg.h>\nint up() { return MODE; }\n',
  };

  it('is never the including file, is not taken from beside it for <...>, and is found by ../ when nothing else fits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apg-include-'));
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' });
    try {
      for (const [path, text] of Object.entries(SOURCES)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      }
      git('init', '-q');
      git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'sources');
      await ensureFresh({ repoRoot: root });
      const db = openExistingDb(join(root, '.aify-graph', 'graph.sqlite'));
      const links = Object.fromEntries(db.all(`SELECT e.source_file AS path, t.file_path AS target FROM edges e JOIN nodes t ON t.id = e.to_id
        WHERE e.relation = 'IMPORTS'`).map(({ path, target }) => [path, target]));
      db.close();
      expect(links).toEqual({
        'a/same.cpp': 'a/same.h', 'b/same.cpp': 'b/same.h', 'b/deep/up.cpp': 'b/same.h', 'app/main.cpp': 'src/lib/only.h', 'c/config.cpp': 'cfg.h',
        'c/dotted.cpp': 'cfg.h', 'c/deep/up.cpp': 'cfg.h',
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);
});
