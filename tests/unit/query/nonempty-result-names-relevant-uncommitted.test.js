// A list of callers reads as complete. When a file that is not committed yet mentions the changed symbol, the list says that
// it may be short; when no such file mentions it, it says nothing, because uncommitted files are always there.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { graphExplainDiff } from '../../../mcp/stdio/query/verbs/explain_diff.js';
import { expectAbsentWithLiveMatcher } from '../../helpers/live-matcher.js';

describe("the viewer's explanation of a change discloses an uncommitted caller of a CHANGED symbol", () => {
  let diffRepo = null;
  afterAll(() => { if (diffRepo) rmSync(diffRepo, { recursive: true, force: true }); });

  it('★★★ names the uncommitted file, keyed on the changed-symbol set', async () => {
    diffRepo = mkdtempSync(join(tmpdir(), 'apg-explaindiff-test-'));
    mkdirSync(join(diffRepo, 'src'), { recursive: true });
    writeFileSync(join(diffRepo, 'src', 'base.js'), 'export function target() { return 0; }\n');
    writeFileSync(join(diffRepo, 'src', 'caller1.js'),
      "import { target } from './base.js';\nexport function committedCaller() { return target(); }\n");
    const g = (...a) => execFileSync('git', ['-C', diffRepo, ...a], { encoding: 'utf8', stdio: 'pipe' });
    g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
    g('add', '-A'); g('commit', '-qm', 'base');
    writeFileSync(join(diffRepo, 'src', 'base.js'), 'export function target(extra) { return extra ?? 1; }\n');
    g('add', '-A'); g('commit', '-qm', 'change target');
    await ensureFresh({ repoRoot: diffRepo });

    const asText = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 1));
    const before = asText(await graphExplainDiff({ repoRoot: diffRepo, range: 'HEAD~1..HEAD' }));
    expect(before, 'CONTROL: the verb must enumerate callers, or there is no claim to protect')
      .toMatch(/caller1\.js/);
    expectAbsentWithLiveMatcher(
      /MAY BE INCOMPLETE/,
      {
        forbidden: 'MAY BE INCOMPLETE: src/newcaller.js (untracked) — uncommitted, so not indexed',
        allowed: '"file": "src/caller1.js", "affected_symbols": ["committedCaller"]',
      },
      before,
      'CONTROL: a clean tree carries no clause',
    );

    writeFileSync(join(diffRepo, 'src', 'newcaller.js'),
      "import { target } from './base.js';\nexport function uncommittedCaller() { return target(1); }\n");
    await ensureFresh({ repoRoot: diffRepo });

    const after = asText(await graphExplainDiff({ repoRoot: diffRepo, range: 'HEAD~1..HEAD' }));
    expectAbsentWithLiveMatcher(
      /uncommittedCaller/,
      {
        forbidden: '"affected_symbols": ["uncommittedCaller"]',
        // The caller that IS enumerated, and it shares a suffix — a matcher loose enough to confuse
        // the two fails here instead of passing quietly.
        allowed: '"affected_symbols": ["committedCaller"]',
      },
      after,
      'the uncommitted caller is genuinely absent — that is the gap',
    );
    expect(after, 'so the blast radius must be flagged as possibly short').toMatch(/MAY BE INCOMPLETE/);
    expect(after).toMatch(/newcaller\.js/);
  }, 180_000);
});
