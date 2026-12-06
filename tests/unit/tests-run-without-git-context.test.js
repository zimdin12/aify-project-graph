// vitest.config.js removes every GIT_ variable before a worker starts. A Git hook in a linked worktree runs with an
// absolute GIT_DIR and GIT_INDEX_FILE, and a fixture that inherits them acts on the real repository instead of its own
// temp directory. Normal runs set neither, so this file goes red only when run the way a hook runs it:
//   GIT_DIR=<any repo>/.git GIT_INDEX_FILE=<that repo>/.git/index npx vitest run tests/unit/tests-run-without-git-context.test.js
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('a worker inherits no GIT_ variable', () => {
  expect(Object.keys(process.env).filter((name) => name.startsWith('GIT_'))).toEqual([]);
});

it('git in a fresh temp directory finds no repository, so a fixture cannot reach the real one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apg-no-git-context-'));
  try {
    expect(() => execFileSync('git', ['-C', dir, 'rev-parse', '--git-dir'], { stdio: 'pipe' })).toThrow(/not a git repository/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
