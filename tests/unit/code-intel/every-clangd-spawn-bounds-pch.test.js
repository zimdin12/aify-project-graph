// clangd writes a preamble-*.pch per file into the temporary folder unless --pch-storage=memory is set, and never removes
// it: on one machine 3,854 files, 84 GB, from a second place that started clangd without the flag. So every file that starts
// clangd is found here from its source, and there is one: resolve-clangd.js.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLANGD_RESOURCE_ARGS } from '../../../mcp/stdio/code-intel/resolve-clangd.js';

const CODE_INTEL = fileURLToPath(new URL('../../../mcp/stdio/code-intel/', import.meta.url));

// Walk the code-intel tree and return every file that names the clangd binary as something to
// SPAWN. Derived from source at run time so a third spawn site is enrolled automatically.
function filesNamingClangdBinary() {
  const hits = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!entry.endsWith('.js')) continue;
      const source = readFileSync(path, 'utf8');
      // A spawn site declares the binary as a value: `binary: 'clangd'` or resolveClangd()'s
      // command. Mentioning clangd in prose or in an extractor tag is not a spawn.
      if (/binary:\s*'clangd'/.test(source) || /export function buildClangdSpawn/.test(source)) {
        hits.push({ file: path.slice(CODE_INTEL.length).replaceAll('\\', '/'), source });
      }
    }
  };
  walk(CODE_INTEL);
  return hits;
}

describe('every clangd spawn path bounds its PCH storage', () => {
  it('★ one file starts clangd, and it carries the shared flags', () => {
    expect(filesNamingClangdBinary().map((s) => s.file)).toEqual(['resolve-clangd.js']);
    const builder = filesNamingClangdBinary().find((s) => s.file === 'resolve-clangd.js');
    expect(builder.source, 'the builder must compose the shared list, not restate the flags')
      .toMatch(/\.\.\.CLANGD_RESOURCE_ARGS/);
  });

  it('⛔ the shared list actually pins PCH storage to memory', () => {
    // Guards the case where the list survives but its contents are hollowed out — the flag is the
    // whole point, and `disk` is clangd's DEFAULT, so losing it fails silently and expensively.
    expect(CLANGD_RESOURCE_ARGS).toContain('--pch-storage=memory');
    expect(CLANGD_RESOURCE_ARGS.some((a) => a.includes('pch-storage=disk')),
      'disk storage is the failure mode, never the setting').toBe(false);
  });
});
