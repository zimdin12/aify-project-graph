// How many references found no target is counted once and written twice: into the database with the graph, and into the
// manifest after it. The generation says which graph a manifest belongs to, not that its numbers were copied right, so the
// numbers themselves are compared here.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { openExistingDb } from '../../../mcp/stdio/storage/db.js';
import { readGraphPublication } from '../../../mcp/stdio/storage/publication-schema.js';

let root;
const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' });
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'apg-counts-')); git('init', '-q'); mkdirSync(join(root, 'src')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function build(source) {
  writeFileSync(join(root, 'src', 'a.js'), source);
  git('add', '-A');
  git('commit', '-qm', 'change');
  await ensureFresh({ repoRoot: root });
  const text = readFileSync(join(root, '.aify-graph', 'manifest.json'), 'utf8');
  const manifest = JSON.parse(text);
  const db = openExistingDb(join(root, '.aify-graph', 'graph.sqlite'));
  try {
    const { generation, counts } = readGraphPublication(db);
    return { generation, counts, manifest, size: text.length,
      copied: { generation: manifest.generation, unresolved: manifest.dirtyEdgeCount, trustUnresolved: manifest.trustDirtyEdgeCount } };
  } finally { db.close(); }
}

it('the manifest has the numbers of the database after each build, and never the references themselves', async () => {
  const none = await build('export const a = 1;\n');
  expect(none.counts).toEqual({ unresolved: 0, trustUnresolved: 0 });
  expect(none.copied).toEqual({ generation: none.generation, ...none.counts });

  // `node:path` is outside the project on purpose, so it counts as unresolved and not as a gap in the graph.
  const two = await build("import path from 'node:path';\nimport { gone } from './missing.js';\nexport const a = [path, gone];\n");
  expect(two.counts).toEqual({ unresolved: 2, trustUnresolved: 1 });
  expect(two.copied).toEqual({ generation: none.generation + 1, ...two.counts });

  const many = await build(`${Array.from({ length: 600 }, (_, i) => `import './missing${i}.js';`).join('\n')}\n`);
  expect(many.counts).toEqual({ unresolved: 600, trustUnresolved: 600 });
  expect(many.copied).toEqual({ generation: two.generation + 1, ...many.counts });
  expect(many.size, 'every question reads the manifest').toBeLessThan(none.size + 1000);
}, 60_000);
