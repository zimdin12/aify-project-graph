// A one-file git repository, indexed by the real indexer, in its own temp directory. For unit tests that need a real
// graph to call a verb on. A verb called on process.cwd() instead passed only where the checkout's own graph had been
// built, and otherwise started an index of the whole checkout into the checkout's .aify-graph/ (#10).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureFresh } from '../../mcp/stdio/freshness/orchestrator.js';

/** Builds the fixture, whose one file defines `graphPacket`; returns its root and a cleanup function. */
export async function indexedFixtureRepo(prefix = 'apg-indexed-fixture-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  writeFileSync(join(root, 'a.js'), 'export function graphPacket() { return 1; }\n');
  writeFileSync(join(root, '.gitignore'), '.aify-graph/\n');
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
  await ensureFresh({ repoRoot: root });
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
