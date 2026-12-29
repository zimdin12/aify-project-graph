// Run the full suite. Its log stays in the checkout, and so does its verdict, which scripts/gated-push.mjs reads.
//
//   node scripts/run-suite.mjs            # exits with vitest's real code
//
// Both go to .tmp/, which git ignores: nothing the run writes may change the tree that it measures.
//
// ⚠ The exit code is vitest's own, taken from the child process — not from a pipeline, a wrapper, or
// a harness summary. A harness notification has twice reported "exit code 0" for a RED suite in this
// project, so the verdict is written here, by the process that saw it.
import { spawn, execFileSync } from 'node:child_process';
import { createWriteStream, mkdirSync, copyFileSync, appendFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { classifyRunIntegrity } from './lib/suite-run-integrity.mjs';
import { readTreeChanges } from './lib/tree-changes.mjs';
import { clearVerdict, writeVerdict } from './lib/suite-verdict.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEPT = '.tmp/suite';
const DEST = join(REPO, KEPT, 'latest.log');
const SCRATCH = join(tmpdir(), `apg-suite-${process.pid}-${Date.now()}.log`);
// ⛔ A SKIP IS A SILENCE, AND THE LOG USED TO COUNT IT WITHOUT NAMING IT.
//
// The summary line read `4 skipped (4138)` and nothing said which four. A test that starts skipping
// for a CONDITION — a language server missing, a collect the producer declared partial — is then
// indistinguishable from one that passes, because a digit changing from 4 to 5 in a 4138-test summary
// is not something anyone reads. A red gets looked at; a skip count does not.
//
// The dot reporter cannot name them, so a json reporter runs alongside it purely to be parsed here.
//
// ⚠ WHAT THIS DOES NOT DO: escalate. A test that skips run after run is failing, and nothing here
// notices that, because noticing needs a recorded baseline across runs and this script has no memory.
// Naming them is the half that makes the other half possible; it is not the other half.
const RESULTS_JSON = join(tmpdir(), `apg-suite-${process.pid}-${Date.now()}.json`);

mkdirSync(dirname(DEST), { recursive: true });

// ⛔ THE LOG MUST NAME THE COMMIT IT IS A VERDICT FOR.
//
// The copy lands only when vitest exits, so for the ~11 minutes a run takes, latest.log still holds
// the PREVIOUS run's complete log — VITEST_EXIT=0 and all. Grepping it mid-run returns last time's
// pass, and a wait-loop watching for VITEST_EXIT exits instantly on a file that already has one. I
// read 445/3686 as this run's result for a tree that already contained a new 4-test file; only the
// counts failing to move exposed it. A stale PASS and a fresh PASS look identical.
//
// So the log NAMES ITS COMMIT. A reader checks that against HEAD: a log for another commit is visibly stale rather than
// silently authoritative.
const headAtStart = (() => {
  try {
    return execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch { return 'unknown'; }
})();

// ⛔ REFUSE TO RUN ON A DIRTY TREE: the verdict names a commit, so the tree must be that commit.
//
// ⭐ FUNCTIONS, NOT ONE-SHOTS, because the END of the run needs the same two readings. The entry
// check below and the integrity check afterwards must ask the identical question, or they can
// disagree about what "dirty" means and the disagreement would look like a defect in the code.
// Untracked files count too: vitest collects every test file ON DISK, so an uncommitted one joins the run. On
// 2026-11-08 one did, and a gate run for three committed fixes went RED for a file no commit contained.
function readDirty() {
  const changes = readTreeChanges(REPO);
  return changes && [
    ...changes.tracked.map((path) => ({ mark: 'M', path })),
    ...changes.untracked.map((path) => ({ mark: '??', path })),
  ];
}

function readHead() {
  try {
    return execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch { return 'unknown'; }
}

const dirty = readDirty();
if (dirty === null || dirty.length > 0) {
  console.error(dirty === null
    ? 'REFUSED: git could not report the tree, so nothing says what the suite would measure.'
    : 'REFUSED: the tree has tracked changes or untracked files, so the suite would measure a dirty repo.');
  for (const { mark, path } of dirty ?? []) console.error(`  ${mark} ${path}`);
  console.error('\nCommit them, or move untracked files out of the checkout, then re-run. '
    + 'A test file for the next change is the usual untracked one.');
  process.exit(2);
}

clearVerdict(REPO);

// Every skipped test by name, read from the json reporter's output.
//
// ⚠ IT REPORTS ITS OWN FAILURE RATHER THAN NOTHING. If the file is missing or unparseable the section
// says so, because "no skipped tests" and "the reporter did not run" would otherwise render the same
// way — which is the exact substitution this section exists to prevent, one level up.
function namedSkips() {
  let report;
  try {
    report = JSON.parse(readFileSync(RESULTS_JSON, 'utf8'));
  } catch (err) {
    return `\nSKIPPED TESTS: UNKNOWN — could not read the json reporter output (${err.message}).`
      + ' This is NOT a claim that none were skipped.\n';
  }
  const skipped = [];
  for (const file of report.testResults ?? []) {
    for (const t of file.assertionResults ?? []) {
      if (t.status === 'passed' || t.status === 'failed') continue;
      skipped.push(`  [${t.status}] ${file.name ?? '?'} > ${t.fullName ?? t.title ?? '?'}`);
    }
  }
  if (skipped.length === 0) return '\nSKIPPED TESTS: none.\n';
  return `\nSKIPPED TESTS (${skipped.length}) — a skip is not a pass:\n${skipped.join('\n')}\n`;
}

// Strip ANSI: a stripped log stays greppable.
const ANSI = /\x1b\[[0-9;]*m/g;
const out = createWriteStream(SCRATCH);
const write = (chunk) => out.write(String(chunk).replace(ANSI, ''));

const child = spawn('npx', [
  'vitest', 'run',
  '--reporter=dot',
  '--reporter=json', `--outputFile.json=${RESULTS_JSON}`,
], {
  cwd: REPO, shell: process.platform === 'win32',
});
child.stdout.on('data', write);
child.stderr.on('data', write);

child.on('close', (exitCode) => {
  const code = exitCode ?? 1; // null after a signal, which process.exit would turn into 0
  out.end();
  out.on('finish', () => {
    appendFileSync(SCRATCH, namedSkips());
    appendFileSync(SCRATCH, `\nSUITE FOR COMMIT ${headAtStart}\nFINISHED ${new Date().toISOString()}\nVITEST_EXIT=${code}\n`);
    copyFileSync(SCRATCH, DEST);
    rmSync(SCRATCH, { force: true }); // the finished repo log is the record
    console.log(`suite exit ${code} — log copied to ${KEPT}/latest.log`);

    // ⛔⛔ DID THE TREE HOLD STILL? The entry check refuses a dirty START and then never looks again,
    // so a run can begin at one commit and finish against a tree three commits later while still
    // printing a verdict for the old one. Measured 2026-09-06: that log was on its way to being
    // committed as evidence about a commit it had never seen, and four of its five failures were
    // artifacts of files moving underneath the run.
    const integrity = classifyRunIntegrity({
      headAtStart,
      headAtEnd: readHead(),
      dirtyAtEnd: readDirty()?.map((row) => row.path) ?? null,
    });
    if (code === 0 && integrity.valid) {
      rmSync(RESULTS_JSON, { force: true });
    } else if (existsSync(RESULTS_JSON)) {
      // A failed run's JSON identifies unreported files. Three RPC-timeout runs lost that evidence on 2026-11-13.
      // Retain invalid runs too: vitest exiting zero is not enough to call a moving-tree run green.
      const retained = `${KEPT}/${basename(RESULTS_JSON)}`;
      copyFileSync(RESULTS_JSON, join(REPO, retained)); // temp and repo may be on different volumes
      rmSync(RESULTS_JSON); // remove only the temp copy after retention succeeds
      console.log(`failed-run JSON report retained at ${retained}`);
    }
    if (!integrity.valid) {
      console.error(`\n⛔ VOID — ${integrity.reason}.`);
      console.error('This run measured a moving target, so its exit code says nothing about any commit.');
      console.error('Do not push on it. Re-run on a quiet tree.');
      process.exit(3);
    }

    writeVerdict(REPO, { commit: headAtStart, exit: code });
    console.log(`verdict is for commit ${headAtStart}`);
    console.log(code === 0
      ? 'GREEN. Push this commit.'
      : 'RED. Do not push. Read VITEST_EXIT in the log, not any harness summary.');
    process.exit(code);
  });
});
