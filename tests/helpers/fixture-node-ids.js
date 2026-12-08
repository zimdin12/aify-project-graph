// Every node the extractor mints for a fixture repository, as (file, type, label, id), in a stable order.
//
// Used to pin that a change to one language's extraction leaves another language's node ids byte-identical. The ids
// are code-symbol site ids (language, repo-relative path, byte span), so a change in them means a different graph
// identity for unchanged source. The fixtures are stored LF (.gitattributes eol=lf), so the bytes, and the ids, are
// the same on every checkout.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { extractFile } from '../../mcp/stdio/ingest/extractors/generic.js';
import { getLanguageConfig, hasLanguageConfig } from '../../mcp/stdio/ingest/languages/index.js';

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory()
    ? filesUnder(join(dir, e.name))
    : [join(dir, e.name)]));
}

export function fixtureNodeIds(fixtureDir) {
  const rows = [];
  for (const abs of filesUnder(fixtureDir)) {
    const filePath = relative(fixtureDir, abs).split('\\').join('/');
    // The files the extractor has a language for, e.g. not a Cargo.toml.
    if (!hasLanguageConfig(filePath)) continue;
    const { nodes } = extractFile({ filePath, source: readFileSync(abs, 'utf8'), config: getLanguageConfig(filePath) });
    for (const n of nodes) rows.push({ file: filePath, type: n.type, label: n.label, id: n.id });
  }
  return rows.sort((a, b) => (a.file === b.file ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.file < b.file ? -1 : 1));
}
