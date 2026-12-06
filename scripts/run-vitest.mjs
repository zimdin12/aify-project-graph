// Keep `npm test` consistent with MCP startup: if this checkout was last used
// from another platform (Windows vs WSL), the preflight rebuilds better-sqlite3
// once before Vitest boots.
import '../mcp/stdio/preflight-native.js';
import { pathToFileURL } from 'node:url';
import { parseCLI, startVitest } from 'vitest/node';

/**
 * What `npm test -- <argv>` asks vitest for: the mode, the file filters, and the options.
 *
 * Parsed by vitest's own CLI parser, so an argument means here what it means to `vitest`. This runner used to pass
 * every argument as a file filter, and `npm test -- --project unit` then ran the files whose path contains "unit" in
 * both tiers instead of the unit project (#10).
 */
export function vitestRequest(argv) {
  const { filter, options } = parseCLI(['vitest', ...argv]);
  const watch = options.watch === true;
  return { mode: watch ? 'watch' : 'test', filters: filter, options: { ...options, run: !watch, watch } };
}

// ⛔ THIS RUNNER USED TO PASS `config: false` AND `pool: 'threads'`, WHICH DISCARDED
// vitest.config.js ENTIRELY — the file `npm test` is supposed to be configured by.
//
// vitest.config.js pins two settings and explains at length why each is load-bearing:
// `pool: 'forks'` (relative-reporoot.test.js calls process.chdir(), which THROWS in the
// `threads` pool) and `fileParallelism: false` (real clangd/tsserver/pyright tests lose
// races for CPU when run concurrently). Both were written INTO THE CONFIG while this
// runner was already ignoring it, so `npm test` ran threads-parallel and failed 4 tests
// that pass under `node node_modules/vitest/vitest.mjs`. Same tree, two runners, two
// answers — and the documented command was the one that lied.
//
// ★ The config's own comment claims the requirement "travels with the repo rather than
// with my installed version". It did not travel as far as the repo's own test script.
// That is the recurring shape here: the fix reached one emitter, not the one people use.
//
// ⇒ Nothing about the suite is configured here now. include / timeouts / pool /
// fileParallelism have exactly one home. Guarded by tests/unit/test-runner-config.test.js.
// ⚠ In run mode startVitest closes the run itself, and the global teardown can fail it there: a parallel unit-tier
// test that started a language server (tests/helpers/temp-root.global.js). That rejection used to end the process
// with exit 1 and no reason printed; the vitest CLI prints it, so this runner must too.
async function main() {
  const { mode, filters, options } = vitestRequest(process.argv.slice(2));
  let ctx;
  try {
    ctx = await startVitest(mode, filters, options);
  } catch (error) {
    console.error(error?.message ?? error);
    process.exit(1);
  }

  if (!ctx) {
    process.exit(1);
  }

  if (mode === 'watch') {
    await new Promise(() => {});
  }

  const failed = ctx.state.getCountOfFailedTests?.() ?? 0;
  const errors = ctx.state.getCountOfErrors?.() ?? 0;

  await ctx.close();

  process.exit(failed || errors ? 1 : 0);
}

// Run only as the npm test entry point; the request is imported by its test.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
