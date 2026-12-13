import { afterAll } from 'vitest';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

// collect() writes a normalized compile database under the project root even with a fake LSP.
export function privateCppFixture() {
  const root = mkdtempSync(join(tmpdir(), 'apg-cpp-provider-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  cpSync('tests/fixtures/code-intel/cpp-fixture-repo', root, {
    recursive: true,
    filter: path => basename(path) !== '.aify-graph',
  });
  return root;
}
