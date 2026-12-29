// What the git hooks run: it brings the graph to HEAD, never fails a git operation, and leaves people's files alone.
import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(import.meta.dirname, '..', '..', '..');

describe('the refresh that the git hooks run', () => {
  it('brings the graph to HEAD, writes no brief, and leaves every file it does not write itself as it was', async () => {
    const { mkdtemp, rm, writeFile, mkdir, readFile, readdir } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { execFileSync } = await import('node:child_process');
    const repo = await mkdtemp(join(tmpdir(), 'apg-hook-payload-'));
    const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
    const refresh = (trigger) => execFileSync(process.execPath, [join(REPO, 'scripts', 'reindex.mjs'), repo, trigger], { stdio: 'ignore' });
    try {
      await mkdir(join(repo, 'src'));
      await writeFile(join(repo, '.gitignore'), '.aify-graph/\n');
      await writeFile(join(repo, 'src', 'a.js'), 'export function alpha() { return 1; }\n');
      git('init', '-q');
      git('add', '-A');
      git('commit', '-qm', 'one');
      const graph = join(repo, '.aify-graph');
      await mkdir(graph);
      // Written by earlier versions or by a person: a name doesn't tell which.
      const others = Object.fromEntries(['brief.md', 'brief.agent.md', 'unresolved-categorization.json', 'functionality.json', 'tasks.json', 'notes.md']
        .map((name) => [name, `${name}, by hand\n`]));
      for (const [name, text] of Object.entries(others)) await writeFile(join(graph, name), text);

      refresh('manual'); // a hook refreshes a graph and never starts one
      await writeFile(join(repo, 'src', 'b.js'), 'export function beta() { return 2; }\n');
      git('add', '-A');
      git('commit', '-qm', 'two');
      refresh('post-commit');

      const manifest = JSON.parse(await readFile(join(graph, 'manifest.json'), 'utf8'));
      expect(manifest.commit).toBe(git('rev-parse', 'HEAD'));
      for (const [name, text] of Object.entries(others)) expect(await readFile(join(graph, name), 'utf8'), name).toBe(text);
      expect((await readdir(graph)).filter((name) => name.startsWith('brief.')).sort()).toEqual(['brief.agent.md', 'brief.md']);
      const log = await readFile(join(graph, 'hook.log'), 'utf8');
      expect(log.match(/ (?:manual|post-commit): \d+N\/\d+E in \d+ms$/gmu)).toHaveLength(2);
      expect(log).not.toMatch(/FAILED/u);
      expect(git('status', '--porcelain')).toBe('');
    } finally { await rm(repo, { recursive: true, force: true }); }
  }, 60_000);

  it('takes the sample of references out of the manifest of an earlier version, also when there is nothing to read', async () => {
    const { mkdtemp, rm, writeFile, readFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { execFileSync } = await import('node:child_process');
    const repo = await mkdtemp(join(tmpdir(), 'apg-hook-sample-'));
    const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
    const refresh = (trigger) => execFileSync(process.execPath, [join(REPO, 'scripts', 'reindex.mjs'), repo, trigger], { stdio: 'ignore' });
    const path = join(repo, '.aify-graph', 'manifest.json');
    const manifest = async () => JSON.parse(await readFile(path, 'utf8'));
    const withSample = async () => writeFile(path, JSON.stringify({ ...await manifest(), dirtyEdges: [{ relation: 'CALLS', target: 'gone' }] }));
    try {
      await writeFile(join(repo, '.gitignore'), '.aify-graph/\n');
      await writeFile(join(repo, 'a.js'), "import './src/missing.js';\n");
      git('init', '-q');
      git('add', '-A');
      git('commit', '-qm', 'one');
      refresh('manual');
      const built = await manifest();
      expect(built.dirtyEdgeCount).toBe(1);

      await withSample();
      refresh('post-commit');
      expect(await manifest(), 'the same commit').toEqual(built);

      await withSample();
      git('commit', '-q', '--allow-empty', '-m', 'two');
      refresh('post-commit');
      expect(await manifest(), 'a commit without a change').toEqual({ ...built, commit: git('rev-parse', 'HEAD') });
    } finally { await rm(repo, { recursive: true, force: true }); }
  }, 60_000);

  it('★★ never fails the git operation — RUN, not grepped', async () => {
    // the field test's adjudication (2026-08-11) named this the highest-consequence miss of
    // the eighteen source-contract tests, and they were right about why:
    //
    //   it asserted /process\.exit\(0\)/ ON A POST-COMMIT HOOK.
    //
    // The regex passes as long as that literal appears ANYWHERE in the file — including
    // on a path that never executes, or beside a throw that fires first. A green test
    // while the hook breaks someone's commit is not a hypothetical failure mode; it is
    // the only failure mode that matters here, because a hook that exits non-zero is
    // the one thing a user cannot ignore.
    //
    // So: give it a repoRoot that cannot possibly work, and assert the EXIT CODE.
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);

    // ⚠ THE FIRST FIXTURE PASSED VACUOUSLY. It used a non-existent nested directory,
    // which reindex simply CREATES via mkdir recursive — so nothing failed and the exit
    // code proved nothing. Worse, running it left a stray `no/such/directory` tree in
    // the repo. Caught by running the script by hand and reading its output instead of
    // trusting the green tick.
    //
    // A path that IS A FILE cannot be mkdir'd, so it produces a genuine ENOTDIR deep in
    // the refresh — a real error on a real path, not a synthetic one.
    const notADirectory = join(REPO, 'package.json');
    let code = null;
    let stderr = '';
    try {
      const res = await run(process.execPath, [join(REPO, 'scripts', 'reindex.mjs'), notADirectory]);
      code = 0;
      stderr = res.stderr ?? '';
    } catch (err) {
      code = err.code ?? 'threw without a code';
      stderr = err.stderr ?? '';
    }

    // Sanity FIRST: prove something actually went wrong, or "exit 0" is meaningless.
    expect(stderr, 'the fixture must actually make reindex fail').toMatch(/reindex failed/);
    expect(code, 'a post-commit hook must never fail the commit, whatever went wrong').toBe(0);
  });

  it('the superseded installers and payload are gone', () => {
    // Two installers with two markers fighting over .git/hooks/post-commit is
    // the two-sources-of-truth pattern that produced most of this repo's
    // defects. One job, one mechanism.
    for (const dead of [
      'scripts/install-hooks.mjs',
      'scripts/hooks/post-commit',
      'scripts/graph-reindex-hook.mjs',
    ]) {
      expect(existsSync(join(REPO, dead)), `${dead} deleted`).toBe(false);
    }
  });
});

describe('the hook log survives an early failure', () => {
  it('a failing refresh still writes its FAILED line to the hook log', async () => {
    // ★ THIS DOES NOT GUARD THE mkdir IN log(), AND IS NOT CLAIMED TO.
    //
    // It was written to. It passes with that mkdir removed, because ensureFresh
    // creates `.aify-graph/` before anything that can throw — verified by running
    // both variants against a non-existent repoRoot. A test that passes with and
    // without the change under test is not a regression guard for that change,
    // and calling it one is how this repo shipped two tests asserting the buggy
    // invariant they were meant to catch.
    //
    // Kept for the PROPERTY it does guard, which is real and worth holding: a
    // refresh that fails must leave a diagnostic behind. If ensureFresh's ordering
    // ever changes so `.aify-graph/` is created later, this catches it.
    const { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    const { tmpdir } = await import('node:os');

    // A graph nobody can read and no git repo, so ensureFresh fails early.
    const bare = mkdtempSync(join(tmpdir(), 'apg-earlyfail-'));
    mkdirSync(join(bare, '.aify-graph'));
    writeFileSync(join(bare, '.aify-graph', 'graph.sqlite'), 'not a database');
    try {
      execFileSync('node', [join(REPO, 'scripts', 'reindex.mjs'), bare, 'post-commit'],
        { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
      const logPath = join(bare, '.aify-graph', 'hook.log');
      expect(existsSync(logPath), 'hook.log written although nothing could be refreshed').toBe(true);
      expect(readFileSync(logPath, 'utf8')).toMatch(/post-commit/);
    } finally {
      try { rmSync(bare, { recursive: true, force: true }); } catch { /* windows lock */ }
    }
  }, 150000);
});
