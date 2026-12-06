// ⛔ ONE TEMP ROOT PER RUN, REMOVED WHOLESALE. This exists because per-test cleanup FAILED AT SCALE.
//
// Measured 2026-09-02 on this machine: 379,380 leaked temp directories in %TEMP% — 328,427 of them
// ours (`apg-*`, `system-inclu*`) — ~26 GB, accumulating since 2026-05-31, at roughly 2,000–4,000
// per full suite run. They came from many different test files, each calling `mkdtempSync` and each
// relying on its own `afterAll` to clean up. Dozens of authoring sites, no gate, so the ones that
// forgot were invisible.
//
// ⚠ AND THE COST WAS NOT THE BYTES. 379k directories made every enumeration of %TEMP% crawl for
// minutes, which is why the disk investigation itself was so slow. Then the volume hit 100% and the
// suite died with ENOSPC — `head` could not write to a pipe.
//
// ⇒ THE FIX IS MECHANICAL, NOT A DISCIPLINE. `vitest.config.js` points TEMP/TMP/TMPDIR at a fresh
// per-run directory, so every `mkdtempSync(join(os.tmpdir(), …))` in every test — and anything a
// spawned child writes to its temp dir, clangd included — lands inside ONE directory that this
// teardown deletes in a single operation. A test that forgets to clean up is now harmless.
import { rmSync, readdirSync, statSync, existsSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { SOURCE_READS_FILE, RAN_FILE, KNOWN_PRODUCT_SOURCE_READERS, unlistedReaders, staleReaders } from './source-text-reads.js';

const ROOT_PREFIX = 'apg-vitest-';

// ⚠ SELF-HEALING, because a crashed or killed run never reaches teardown. Without this, the very
// failure mode that motivated the fix — an aborted suite — would quietly rebuild the pile.
// One hour is comfortably longer than the full suite (~13 min) and short enough to bound growth.
function pruneAbandonedRoots(keepPath) {
  const parent = tmpdir();
  let entries = [];
  try { entries = readdirSync(parent); } catch { return 0; }
  const cutoff = Date.now() - 60 * 60 * 1000;
  let pruned = 0;
  for (const name of entries) {
    if (!name.startsWith(ROOT_PREFIX)) continue;
    const path = join(parent, name);
    if (path === keepPath) continue;
    try {
      if (statSync(path).mtimeMs > cutoff) continue; // another run may be live in it
      rmSync(path, { recursive: true, force: true });
      pruned += 1;
    } catch { /* in use, or vanished under us — either way not ours to force */ }
  }
  return pruned;
}

// Every refusal the unit-tier guard recorded, including ones product code caught and turned into "server unavailable".
// Read from inside the root being removed (vitest.config.js puts the record there), so a test that drives this
// teardown on a scratch root never picks up the real run's record.
export const REFUSALS_FILE = 'language-server-refusals.log';
function languageServerRefusals(root) {
  const path = join(root, REFUSALS_FILE);
  if (!existsSync(path)) return [];
  return [...new Set(readFileSync(path, 'utf8').split('\n').filter(Boolean))];
}

function recordLines(root, name) {
  const path = join(root, name);
  if (!existsSync(path)) return [];
  return [...new Set(readFileSync(path, 'utf8').split('\n').filter(Boolean))];
}
const productSourceReads = (root) => recordLines(root, SOURCE_READS_FILE);
export const ranTestFiles = (root) => recordLines(root, RAN_FILE);

// The test files this run saw reading product source text, printed every run. The error names any reader not on the
// list and, when `ran` is given, any listed file that ran and read nothing. `ran` is null when that cannot be judged.
export function sourceTextVerdict(records, known = KNOWN_PRODUCT_SOURCE_READERS, root = '', ran = null) {
  const readers = [...new Set(records.map((r) => r.split('\t')[0]))].sort();
  const unlisted = unlistedReaders(records, known);
  const stale = ran ? staleReaders(records, ran, known) : [];
  const staleError = stale.length === 0 ? null
    : `${stale.length} file(s) on KNOWN_PRODUCT_SOURCE_READERS ran and read no product source text. Remove each from`
      + ` the list (tests/helpers/source-text-reads.js), so a new reader cannot take its place unnoticed:\n`
      + stale.map((f) => `  ${f}`).join('\n');
  // The root is named because a test drives this teardown on a scratch root, and its "0" lands in the same log.
  const report = `[source-text] ${readers.length} test file(s) read product source text in ${basename(root)}`
    + ` (ratchet list: ${known.size}):\n${readers.map((f) => `  ${f}`).join('\n')}\n`;
  const unlistedError = unlisted.length === 0 ? null
    : `${unlisted.length} test file(s) read product source text and are not on KNOWN_PRODUCT_SOURCE_READERS`
      + ` (tests/helpers/source-text-reads.js). A test that reads source cannot fail when the behaviour breaks: run the`
      + ` code instead, or add the file with a reason if its artifact under test is text.\n${unlisted.map((f) => {
        const read = records.filter((r) => r.startsWith(`${f}\t`)).map((r) => r.split('\t')[1]);
        return `  ${f} read ${[...new Set(read)].join(', ')}`;
      }).join('\n')}`;
  return { report, error: [unlistedError, staleError].filter(Boolean).join('\n') || null };
}

export default function setup(project) {
  // The root itself is created in vitest.config.js, because the value must reach the worker `env`
  // at config-evaluation time. This hook owns only its REMOVAL.
  const root = process.env.APG_TEST_TMP_ROOT;
  // A test-name filter can skip the one test in a listed file that reads source, so such a run judges no stale entry.
  const filtered = Boolean(project?.config?.testNamePattern);

  return () => {
    const pruned = pruneAbandonedRoots(root);
    if (pruned > 0) process.stderr.write(`[temp-root] pruned ${pruned} abandoned run root(s)\n`);
    // Each vitest project runs this teardown; the first removes the root, and a second reading the vanished record would
    // print a false "0 files read product source".
    if (!root || !existsSync(root)) return;
    // Read before the root (which holds it) is deleted; fail after, so cleanup still happens.
    const refusals = languageServerRefusals(root);
    const sourceText = sourceTextVerdict(productSourceReads(root), KNOWN_PRODUCT_SOURCE_READERS, root,
      filtered ? null : ranTestFiles(root));
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      // Never fail the run over cleanup — a locked handle from a child that outlived the suite is
      // possible, and the next run's prune will collect it. Stated, not silent.
      process.stderr.write(`[temp-root] could not remove ${root}: ${error.message}\n`);
    }
    if (refusals.length > 0) {
      throw new Error(`a parallel unit-tier test started a real language server ${refusals.length} time(s); move each`
        + ` file below to LSP_TIER in vitest.config.js (tests/helpers/unit-tier-forbids-language-servers.js):\n${refusals.join('\n')}`);
    }
    process.stderr.write(sourceText.report);
    if (sourceText.error) throw new Error(sourceText.error);
  };
}
