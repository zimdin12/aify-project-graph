// Check the reserved-commit content witness against the real StateCard source in a scratch repository.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveAnchor, STAMP_VERSIONS } from '../../../scripts/lib/anchor-resolver.mjs';
import { makeInstruments } from '../../../scripts/lib/provider-runtime.mjs';

const path = 'ui/src/lib/StateCard.svelte';
const [dashboard, revision] = process.argv.slice(2);
assert.ok(dashboard && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision ?? ''), 'pass dashboard checkout and full commit');
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const original = git(dashboard, 'cat-file', 'blob', `${revision}:${path}`);
assert.equal(original.split('</script>').length, 2, 'the specimen has one script block');
const fixture = original.replace('</script>', '  const witnessNumber = 313;\n  function witnessBody() { return 419; }\n</script>');
const scratch = mkdtempSync(join(tmpdir(), 'apg-state-card-witness-'));
try {
  git(scratch, 'init', '-q');
  git(scratch, 'config', 'core.autocrlf', 'false');
  mkdirSync(dirname(join(scratch, path)), { recursive: true });
  const observe = (label, text, expected, stamp = null) => {
    writeFileSync(join(scratch, path), text);
    git(scratch, 'add', '--', path);
    git(scratch, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', label);
    const commit = git(scratch, 'rev-parse', 'HEAD').trim();
    const { row } = resolveAnchor({ repoRoot: scratch, item: { watchId: 'w', anchor: { kind: 'file', path }, stamp }, deps: makeInstruments(scratch, { contentAt: commit }) });
    assert.equal(row.status, expected, label);
    assert.equal(row.stamp.stampVersion, STAMP_VERSIONS.content);
    assert.deepEqual(row.stampWitness, { scope: 'whole-file-utf8-lf-v1', source: 'git-blob', commit, complete: true });
    console.log(`${label}: ${row.status} ${row.stamp.hash.slice(0, 16)} witnessed`);
    return row.stamp;
  };
  console.log(`StateCard source ${revision}`);
  const originalStamp = observe('original', original, 'restamp');
  observe('original unchanged', original, 'unchanged', originalStamp);
  const baseline = observe('fixture baseline', fixture, 'restamp');
  observe('fixture unchanged', fixture, 'unchanged', baseline);
  observe('CRLF only', fixture.replace(/\r?\n/gu, '\r\n'), 'unchanged', baseline);
  observe('top-level value only', fixture.replace('= 313;', '= 314;'), 'changed', baseline);
  observe('function literal only', fixture.replace('return 419;', 'return 420;'), 'changed', baseline);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
