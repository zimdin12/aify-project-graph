// `callers` against the real TypeScript language server and a real index. The stand-in in provider-callers.test.js
// cannot show what the server itself knows: which files it has read, and whether its copy of them is current.
import { afterAll, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { getLiveSession, shutdownAllSessions } from '../../../mcp/stdio/code-intel/live.js';
import { answerProviderRequest } from '../../../scripts/lib/provider-worker.mjs';

const CALLER = 'import { split } from "./router.js";\nexport function match(path: string) {\n  return split(path);\n}\n';
const FILES = {
  '.gitignore': '.aify-graph/\n',
  'router.ts': 'export function split(path: string): string[] {\n  return [path];\n}\n',
  'caller.ts': CALLER,
  'server.ts': 'import { match } from "./caller.js";\nexport function serve() {\n  return match("/");\n}\n',
  'words.ts': 'export function words(text: string) {\n  return text.split(" ");\n}\n',
};
const TSCONFIG = { 'tsconfig.json': '{ "compilerOptions": { "module": "nodenext" }, "include": ["*.ts"] }\n' };

const made = [];
async function repository(files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'apg-callers-real-')));
  made.push(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
  await ensureFresh({ repoRoot: root });
  return root;
}
async function callersOf(symbol, repoRoot) {
  const answer = await answerProviderRequest({ id: '1', call: 'callers', args: { symbol }, repoRoot });
  expect(answer.ok, answer.problem).toBe(true);
  expect(answer.value.checkedBy.languageServer, JSON.stringify(answer.value.checkedBy)).toBe(true);
  return answer.value;
}
const places = ({ callers }) => callers.map(({ from, line, text }) => [from.path, line, text]);

beforeEach(shutdownAllSessions);
afterAll(async () => {
  await shutdownAllSessions();
  for (const root of made) rmSync(root, { recursive: true, force: true });
});

// Without a tsconfig.json the server knows only the files it has opened, so the caller's file has to be opened for it.
it.each([['with a tsconfig.json', TSCONFIG], ['without one', {}]])('★★★ %s, the first question to a cold server names the real caller and leaves string methods out', async (_, config) => {
  const value = await callersOf('split', await repository({ ...FILES, ...config }));
  expect(places(value)).toEqual([['caller.ts', 3, 'return split(path);']]);
  expect(value.sameName.links.map(({ path }) => path), 'CONTROL: the index ties the string method to it').toEqual(['words.ts']);
}, 90_000);

it('★★★ a file an earlier question opened is not answered from its old text after an edit', async () => {
  const root = await repository({ ...FILES, ...TSCONFIG });
  expect(places(await callersOf('match', root)), 'CONTROL: this question opens caller.ts').toEqual([['server.ts', 3, 'return match("/");']]);
  writeFileSync(join(root, 'caller.ts'), `// one\n// two\n${CALLER}`);
  expect(places(await callersOf('split', root))).toEqual([['caller.ts', 5, 'return split(path);']]);
}, 90_000);

it.each([['with a tsconfig.json', TSCONFIG, 10, 1], ['without one', {}, 4, 2]])('★★★ %s, many questions leave no more files open than the last one named', async (_, config, questions, atMost) => {
  const root = await repository({ ...FILES, ...config });
  for (let i = 0; i < questions; i += 1) await callersOf(i % 2 === 0 ? 'split' : 'match', root);
  const { openedUris } = await getLiveSession({ language: 'typescript', projectRoot: root });
  expect(openedUris.size).toBeGreaterThan(0);
  expect(openedUris.size).toBeLessThanOrEqual(atMost);
}, 90_000);
