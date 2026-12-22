// Shell: the functions a script declares. Other languages inside a script are text to it.
import { expect, it } from 'vitest';
import { extractFile } from '../../../mcp/stdio/ingest/extractors/generic.js';
import { getLanguageConfig } from '../../../mcp/stdio/ingest/languages/index.js';

const SCRIPT = `#!/usr/bin/env bash
one() { two "$1"; }
function two {
  node - <<'JS'
    function inner() { return 1; }
JS
}
function three() ( cd /tmp )
if true; then four() { :; }; fi
echo "five() { :; }"
`;

it.each(['run.sh', 'wrappers/launch.sh.in'])('%s: every way to declare a function, and no calls', (filePath) => {
  const { nodes, refs, coverage } = extractFile({ filePath, source: SCRIPT, config: getLanguageConfig(filePath) });
  expect(coverage.parseHadError).toBe(false);
  expect(nodes.filter(({ type }) => type === 'Function').map(({ label, start_line: line }) => `${line} ${label}`)).toEqual(['2 one', '3 two', '8 three', '9 four']);
  expect(refs).toEqual([]);
});
