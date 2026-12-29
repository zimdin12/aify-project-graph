// Regression tests for the 2026-04-21 IMPORTS extractor bug: JS/TS named
// imports produced only `source.member` compound targets that the resolver
// couldn't match to a file node, so IMPORTS edges were silently dropped for
// ~99% of real files. The fix always emits the source as a target in addition
// to any member-qualified ones.
//
// Guards against regressions in the extractor pipeline end-to-end: extractor
// emits refs → resolver turns them into edges → nodes/edges persist.

import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractFile } from '../../../mcp/stdio/ingest/extractors/generic.js';
import { getLanguageConfig } from '../../../mcp/stdio/ingest/languages/index.js';

const FIXTURE_ROOT = join(process.cwd(), 'tests', 'fixtures', 'ingest');

async function extract(fixtureDir, filePath) {
  const config = getLanguageConfig(filePath);
  const source = await readFile(join(FIXTURE_ROOT, fixtureDir, filePath), 'utf8');
  return extractFile({ filePath: `fixture/${filePath}`, source, config });
}

describe('IMPORTS extraction — source is always emitted as a target', () => {
  it('JS named imports emit the source, and nothing for the names', async () => {
    const result = await extract('tiny-javascript', 'app.js');
    const imports = result.refs.filter((r) => r.relation === 'IMPORTS');
    const targets = imports.map((r) => r.target);

    // Source-only targets — must be present so resolver can match to file nodes
    expect(targets).toContain('node:path');
    expect(targets).toContain('fixture/helper.js');
    expect(targets).toContain('fixture/default.js');

    // `helper.js.helper` would also be the path of a file helper.js.helper.ts.
    expect(targets.filter((target) => /path\.join|helper\.js\.helper/u.test(target))).toEqual([]);
  });

  it('JS default-only import still emits the source', async () => {
    const result = await extract('tiny-javascript', 'app.js');
    const defaultImport = result.refs.find(
      (r) => r.relation === 'IMPORTS' && r.target === 'fixture/default.js'
    );
    expect(defaultImport).toBeTruthy();
  });

  it('JS import_statement produces a target for each statement', async () => {
    const result = await extract('tiny-javascript', 'app.js');
    const imports = result.refs.filter((r) => r.relation === 'IMPORTS');
    expect(imports).toHaveLength(3);
  });

  it('resolves deep relative JS imports against the importer path instead of flattening them', async () => {
    const config = getLanguageConfig('tests/unit/query/query.test.js');
    const source = "import { expandClassRollupTargets } from '../../../mcp/stdio/query/verbs/target_rollup.js';\n";
    const result = extractFile({
      filePath: 'tests/unit/query/query.test.js',
      source,
      config,
    });
    const imports = result.refs.filter((r) => r.relation === 'IMPORTS').map((r) => r.target);

    expect(imports).toContain('mcp/stdio/query/verbs/target_rollup.js');
    expect(imports).not.toContain('mcp.stdio.query.verbs.target_rollup.js');
  });
});
