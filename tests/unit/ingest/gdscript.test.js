// GDScript: what a script declares, and that a graph built before .gd was read picks those files up by itself.
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractFile } from '../../../mcp/stdio/ingest/extractors/generic.js';
import { getLanguageConfig } from '../../../mcp/stdio/ingest/languages/index.js';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { fileStructuralFingerprint } from '../../../mcp/stdio/ingest/fingerprint.js';
import { resolveAnchor, STAMP_VERSIONS } from '../../../scripts/lib/anchor-resolver.mjs';
import { openDb } from '../../../mcp/stdio/storage/db.js';

const fixture = readFileSync(new URL('../../fixtures/ingest/tiny-gdscript/ship.gd', import.meta.url), 'utf8');
const extract = (source) => extractFile({ filePath: 'ship.gd', source, config: getLanguageConfig('ship.gd') });
const declared = ({ nodes }) => nodes.filter(({ type }) => !['File', 'Module'].includes(type))
  .map(({ type, start_line: line, extra }) => `${line} ${type} ${extra.qname.replace(/^ship\./u, '')}`);

describe('what a script declares', () => {
  it('functions, classes, enums, signals and constants, each with its owner and line', () => {
    const extracted = extract(fixture);
    expect(declared(extracted)).toEqual([
      '1 Class Ship', '3 Variable landed', '4 Type Phase', '6 Variable LIMIT', '7 Variable Other', '10 Function _init', '12 Function of',
      '17 Class Leg', '18 Variable Leg.LENGTH', '19 Method Leg._init', '20 Method Leg.fold', '22 Function helper', '24 Test test_it_lands']);
    expect(extracted.nodes.find(({ label }) => label === 'of').extra.signature).toContain('text: String');
  });

  it('no call or import, which would tie it to scripts it does not know', () => {
    expect(extract(fixture).refs).toEqual([]);
  });

  it('a spot the grammar cannot read is reported and costs no declaration', () => {
    const extracted = extract('func a(kit):\n\tok(kit); if not kit.ok: return\n\tpass\nfunc b(): pass\n');
    expect(extracted.coverage.parseHadError).toBe(true);
    expect(declared(extracted)).toEqual(['1 Function a', '4 Function b']);
  });
});

// Before an extractor existed for .gd, the sweep watched a script's text. Only its declarations are read now, so a watch
// by extraction would call an edited function body unchanged, and could not watch a script with an unread spot at all.
describe('a watched script', () => {
  const watch = (source, stamp = null) => resolveAnchor({ item: { watchId: 'w', anchor: { path: 'ship.gd', kind: 'file' }, stamp }, deps: {
    languageOf: getLanguageConfig, isDocument: () => false, isPresent: () => true, readSource: () => source,
    extract: ({ source: text }) => extract(text), fileFingerprint: fileStructuralFingerprint } }).row;

  it.each([['read in full', 'func a():\n\treturn 1\n'], ['with a spot the grammar cannot read', 'func a(kit):\n\tok(kit); if not kit.ok: return 1\n']])(
    '%s reports a changed body', (_, source) => {
      const { stamp } = watch(source);
      expect(stamp.stampVersion).toBe(STAMP_VERSIONS.content);
      expect(watch(source, stamp).status).toBe('unchanged');
      expect(watch(source.replace('return 1', 'return 2'), stamp).status).toBe('changed');
    });
});

describe('a graph built before a language was read', () => {
  const roots = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  it('reads its files on the next refresh, once, without a full rebuild', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apg-gdscript-'));
    roots.push(root);
    for (const [file, text] of [['ship.gd', fixture], ['a.js', 'export function alpha() {}\n'], ['.gitignore', '.aify-graph/\n']]) writeFileSync(join(root, file), text);
    const git = (...args) => execFileSync('git', ['-C', root, ...args]);
    git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
    const graphDir = join(root, '.aify-graph');
    const heldFiles = (forget) => {
      const db = openDb(join(graphDir, 'graph.sqlite'));
      try {
        if (forget) { db.run('DELETE FROM edges WHERE source_file = $f', { f: forget }); db.run('DELETE FROM nodes WHERE file_path = $f', { f: forget }); db.run('DELETE FROM file_extractions WHERE file_path = $f', { f: forget }); }
        return db.all("SELECT file_path FROM nodes WHERE type = 'File' ORDER BY 1").map((row) => row.file_path);
      } finally { db.close(); }
    };
    await ensureFresh({ repoRoot: root });
    expect(heldFiles()).toEqual(['a.js', 'ship.gd']);

    // The graph as an older version left it: no .gd file, and a manifest that says so.
    expect(heldFiles('ship.gd')).toEqual(['a.js']);
    const manifestPath = join(graphDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, extractedExtensions: manifest.extractedExtensions.filter((ext) => ext !== '.gd') }));

    await new Promise((resolve) => { setTimeout(resolve, 5100); }); // past the cache of a graph just found fresh
    const refreshed = await ensureFresh({ repoRoot: root });
    expect(refreshed.processedFiles).toEqual(['ship.gd']);
    expect(heldFiles()).toEqual(['a.js', 'ship.gd']);
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).extractedExtensions).toContain('.gd');
  });
});
