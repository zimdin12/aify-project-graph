// What the last full test run said, for the push check: { commit, exit }. The runner writes it last, and only when the
// checkout stood still, so a run that is still going, was stopped or measured a moving tree has no verdict.
// It is a file of its own because a log also holds what the tests print, and a test can print anything.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const fileOf = (repo) => join(repo, '.tmp', 'suite', 'verdict.json');

/** At the start of a run: what an earlier run said no longer counts. */
export function clearVerdict(repo) { rmSync(fileOf(repo), { force: true }); }

export function writeVerdict(repo, { commit, exit }) {
  mkdirSync(dirname(fileOf(repo)), { recursive: true });
  writeFileSync(fileOf(repo), `${JSON.stringify({ commit, exit })}\n`);
}

/** The verdict, or null when there is none that can be read. */
export function readVerdict(repo) {
  try { return JSON.parse(readFileSync(fileOf(repo), 'utf8')); } catch { return null; }
}
