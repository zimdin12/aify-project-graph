// Push HEAD to main, and only when the full test suite passed on exactly that commit.
//
//   node scripts/gated-push.mjs            # pushes the tested commit to origin's main
//   node scripts/gated-push.mjs --check    # only says whether it would
//
// The rule is "full suite green before push", with no exception for documents. On 2026-09-03 a plan went out on the
// fast checks alone, so the rule became this script. It pushes the commit it judged, by its hash: local `main` can be
// another commit than HEAD.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readVerdict } from './lib/suite-verdict.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const git = (args, options) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8', ...options });

/** Why this commit may not be pushed, or null when the suite passed on it. */
function refusal(verdict, head) {
  if (!verdict) return 'no full test run of this checkout has finished with a verdict';
  if (verdict.exit !== 0) return `the last full test run failed (exit ${verdict.exit})`;
  if (verdict.commit !== head) return `the full test run was on ${String(verdict.commit).slice(0, 8)}, and HEAD is ${head.slice(0, 8)}`;
  return null;
}

const args = process.argv.slice(2);
const checkOnly = args.length === 1 && args[0] === '--check';
if (args.length && !checkOnly) {
  console.error('REFUSED: this script pushes the tested commit to main of origin and takes only --check.');
  process.exit(2);
}
const head = git(['rev-parse', 'HEAD']).trim();
const why = refusal(readVerdict(REPO), head);
if (why) {
  console.error(`REFUSED TO PUSH: ${why}.\nRun \`node scripts/run-suite.mjs\`, then push.`);
  process.exit(2);
}
console.log(`The full suite passed on ${head}.`);
if (!checkOnly) git(['push', 'origin', `${head}:refs/heads/main`], { stdio: 'inherit' });
