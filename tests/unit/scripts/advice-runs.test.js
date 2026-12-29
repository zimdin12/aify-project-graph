// The advice an answer or a refresh gives must run where it is read: `apg` is on no PATH, and the reader is in any folder.
import { execFileSync, execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lostVerifiedLinks } from '../../../mcp/stdio/freshness/verified-links.js';
import { runIndexCmd } from '../../../scripts/lib/apg-index.mjs';
import { answerRequest } from '../../../scripts/lib/provider-requests.mjs';
import { readSubgraph } from '../../../scripts/lib/provider-subgraph.mjs';

let base;
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'apg-advice-')); });
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** The commands in a text. */
const commandsIn = (text) => text.match(/node "[^"]+"(?: "[^"]+"| [\w-]+)*/gu) ?? [];

describe('advice that names a command', () => {
  it('for an index of another version, run as written, makes the index current', async () => {
    const root = join(base, 'a project');
    mkdirSync(root);
    writeFileSync(join(root, 'a.js'), 'export function a() { return 1; }\n');
    const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'init');
    expect(await runIndexCmd([root], { print: () => {} })).toBe(0);
    const manifest = join(root, '.aify-graph', 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), extractorVersion: '0.0.1' }));
    const head = git('rev-parse', 'HEAD');
    const ask = () => answerRequest({ request: { call: 'subgraph', args: { path: 'a.js' } }, head, resolveItem: () => { throw new Error('not used'); },
      readSubgraph: (request) => readSubgraph({ repoRoot: root, request, head }) }).value;

    const old = ask();
    expect(old.stale, 'control: the index is of another version').toBe(true);
    const commands = commandsIn(old.refresh);
    expect(commands).toHaveLength(1);
    execSync(commands[0], { cwd: tmpdir(), stdio: 'pipe' });
    expect(ask()).toMatchObject({ stale: false, staleBecause: [] });
    expect(ask().refresh).toBeUndefined();
  }, 120_000);

  it('for lost confirmed links, is one collection for each language that lost some', () => {
    const root = join(base, 'a project');
    const { hint } = lostVerifiedLinks({ cpp: 5, python: 3, typescript: 2 }, { cpp: 1, python: 1, typescript: 2 }, { commit: 'c'.repeat(40), repoRoot: root });
    const project = root.replaceAll('\\', '/');
    expect(commandsIn(hint).map((command) => command.replace(/^node "[^"]+\/bin\/apg\.js" /u, ''))).toEqual([
      `code-intel collect cpp --scope all --import --project-root "${project}"`,
      `code-intel collect python --scope all --import --project-root "${project}"`,
    ]);
    // Run from another folder it looks for this project's graph, and there is none yet.
    mkdirSync(root);
    expect(() => execSync(commandsIn(hint)[1], { cwd: tmpdir(), stdio: 'pipe' })).toThrow(`build it first: node "${process.cwd().replaceAll('\\', '/')}/bin/apg.js" index "${project}"`);
  });
});
