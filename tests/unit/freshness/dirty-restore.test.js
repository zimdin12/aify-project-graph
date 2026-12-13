import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openExistingDb } from '../../../mcp/stdio/storage/db.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { answerProviderRequest } from '../../../scripts/lib/provider-worker.mjs';

let repoRoot;
const git = (...args) => execFileSync('git', ['-C', repoRoot, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
const write = name => writeFileSync(join(repoRoot, 'a.js'), `export function ${name}() {}\n`);
const find = async symbol => {
  const answer = await answerProviderRequest({ repoRoot, id: 'check', call: 'find', args: { symbol } });
  expect(answer.provenance.exhaustive).toBe(false);
  expect(answer.ok, answer.problem).toBe(true);
  return answer.value;
};

beforeEach(() => {
  repoRoot = mkdtempSync(join(tmpdir(), 'apg-dirty-restore-'));
  git('init', '-q');
  write('original');
  git('add', 'a.js'); git('commit', '-qm', 'base');
});
afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));

it.each(['full', 'incremental'])('a %s dirty build cannot outlive a restore at unchanged HEAD', async mode => {
  if (mode === 'incremental') await ensureFresh({ repoRoot });
  write('edited');
  await ensureFresh({ repoRoot });
  const dirty = await find('edited');
  expect(dirty.matched).toBe(1);
  git('restore', 'a.js');
  await ensureFresh({ repoRoot });
  expect(await find('original')).toMatchObject({ matched: 1, stale: false, head: dirty.head });
  expect((await find('edited')).matched).toBe(0);
  expect(dirty.staleBecause).toEqual(['indexed_with_uncommitted_changes']);
});

it('a forced dirty build invalidates the previous clean result within its cache lifetime', async () => {
  await ensureFresh({ repoRoot });
  // Hold only the cache clock fixed: a slow rebuild must not make this pass by expiry.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    const clean = await ensureFresh({ repoRoot });
    expect(await ensureFresh({ repoRoot })).toBe(clean);
    write('forcedEdit');
    await ensureFresh({ repoRoot, force: true });
    expect(await find('forcedEdit')).toMatchObject({ matched: 1, stale: true });
    git('restore', 'a.js');
    await ensureFresh({ repoRoot });
    expect(await find('original')).toMatchObject({ matched: 1, stale: false });
    expect((await find('forcedEdit')).matched).toBe(0);
  } finally { clock.mockRestore(); }
});

it.each(['full', 'incremental'])('%s: a tracked file with no graph rows does not taint the snapshot', async mode => {
  const path = join(repoRoot, 'sample.xyz');
  writeFileSync(path, 'old');
  git('add', 'sample.xyz'); git('commit', '-qm', 'non-source');
  if (mode === 'incremental') await ensureFresh({ repoRoot });
  writeFileSync(path, 'new');
  expect(git('diff', '--name-only').toString().trim()).toBe('sample.xyz');
  await ensureFresh({ repoRoot });
  const db = openExistingDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
  try {
    const count = file => db.get('SELECT count(*) AS n FROM nodes WHERE file_path = $file', { file }).n;
    expect(count('a.js')).toBeGreaterThan(0);
    expect(count('sample.xyz')).toBe(0);
  } finally { db.close(); }
  expect(await find('original')).toMatchObject({ matched: 1, stale: false, staleBecause: [] });
});

it('a tracked document remains a graph input even without a language extractor', async () => {
  const path = join(repoRoot, 'README.md');
  writeFileSync(path, '# Original\n');
  git('add', 'README.md'); git('commit', '-qm', 'document');
  writeFileSync(path, '# Changed\n');
  const result = await ensureFresh({ repoRoot });
  expect(result.dirtyFiles).toEqual(['README.md']);
  expect((await find('original')).staleBecause).toEqual(['indexed_with_uncommitted_changes']);
});

it('a deleted source has no rows but must still be revisited on restore', async () => {
  await ensureFresh({ repoRoot });
  rmSync(join(repoRoot, 'a.js'));
  await ensureFresh({ repoRoot, force: true });
  expect(await find('original')).toMatchObject({ matched: 0, stale: true });
  git('restore', 'a.js');
  await ensureFresh({ repoRoot });
  expect(await find('original')).toMatchObject({ matched: 1, stale: false });
});

it('committing the indexed bytes clears the warning even when no re-extraction is necessary', async () => {
  write('edited');
  await ensureFresh({ repoRoot });
  expect((await find('edited')).stale).toBe(true);
  git('commit', '-qam', 'accept');
  const result = await ensureFresh({ repoRoot });
  expect(result.processedFiles).toEqual([]);
  expect(await find('edited')).toMatchObject({ matched: 1, stale: false, staleBecause: [] });
});
