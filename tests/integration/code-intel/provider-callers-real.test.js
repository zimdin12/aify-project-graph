// `callers` against the real TypeScript language server and a real index, from a cold start. The stand-in in
// provider-callers.test.js cannot show that the server's own answer separates a function from a built-in method.
import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { shutdownAllSessions } from '../../../mcp/stdio/code-intel/live.js';
import { answerProviderRequest } from '../../../scripts/lib/provider-worker.mjs';

// Without a tsconfig.json the server knows only the files it has opened, so the caller's file has to be opened for it.
it.each([['with a tsconfig.json', true], ['without one', false]])('★★★ %s, the first question to a cold server names the real caller and leaves string methods out', async (_, hasConfig) => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'apg-callers-real-'));
  const git = (...args) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });
  try {
    if (hasConfig) writeFileSync(join(repoRoot, 'tsconfig.json'), '{ "compilerOptions": { "module": "nodenext" }, "include": ["*.ts"] }\n');
    writeFileSync(join(repoRoot, '.gitignore'), '.aify-graph/\n');
    writeFileSync(join(repoRoot, 'router.ts'), 'export function split(path: string): string[] {\n  return [path];\n}\n');
    writeFileSync(join(repoRoot, 'caller.ts'), 'import { split } from "./router.js";\nexport function match(path: string) {\n  return split(path);\n}\n');
    writeFileSync(join(repoRoot, 'words.ts'), 'export function words(text: string) {\n  return text.split(" ");\n}\n');
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
    await ensureFresh({ repoRoot });
    const answer = await answerProviderRequest({ id: '1', call: 'callers', args: { symbol: 'split' }, repoRoot });
    expect(answer.ok, answer.problem).toBe(true);
    expect(answer.value.checkedBy.languageServer, JSON.stringify(answer.value.checkedBy)).toBe(true);
    expect(answer.value.callers.map(({ from, line }) => [from.path, from.name, line])).toEqual([['caller.ts', 'match', 3]]);
    expect(answer.value.sameName.links.map(({ path }) => path), 'CONTROL: the index ties the string method to it').toEqual(['words.ts']);
  } finally {
    await shutdownAllSessions();
    rmSync(repoRoot, { recursive: true, force: true });
  }
}, 90_000);
