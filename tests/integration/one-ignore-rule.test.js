// Which files belong to a project is one question. A full build, a collection, a framework plugin and the list of changed
// files each walk the folder themselves, so each of them is compared with git here, not with one another.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensureFresh } from '../../mcp/stdio/freshness/orchestrator.js';
import { getDirtyFileEntriesSync } from '../../mcp/stdio/freshness/git.js';
import { openDb } from '../../mcp/stdio/storage/db.js';
import { enumerateFirstPartyFiles } from '../../mcp/stdio/code-intel/enumerate-first-party.js';
import { relPath, walkFiles } from '../../mcp/stdio/ingest/frameworks/_plugin_utils.js';

let repo;
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const write = (path, text = 'export function f() { return 1; }\n') => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
const IN = ['.github/tools/run.js', 'app.js', 'lib/tool.js', 'src/größe.js', 'src/lib/deep.js', 'src/made/kept.js', 'src/made/new.js', 'src/two words.js', 'src/x.gen.js'];
const OUT = ['lib/other.js', 'lib/sub/deeper.js', 'made/a.js', 'src/made/secret.js', 'src/y.gen.js', 'new/skip.gen.js'];

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'apg-one-rule-'));
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  write('.gitignore', '.aify-graph/\nlib/*\n!lib/tool.js\n!src/lib/\n/made/\n*.gen.js\n');
  write('src/made/.gitignore', 'secret.js\n');
  for (const file of [...IN, ...OUT]) write(file);
  git('add', '.'); git('add', '-f', 'src/x.gen.js'); git('commit', '-qm', 'all');
  await ensureFresh({ repoRoot: repo, force: true });
}, 60_000);
afterAll(() => { try { rmSync(repo, { recursive: true, force: true }); } catch { /* win lock */ } });

it('precondition: this is what git itself lists', () => {
  expect(git('ls-files', '-z').split('\0').filter((f) => f.endsWith('.js')).sort()).toEqual(IN);
});

it('★★★ the graph holds the files git lists, and no other', () => {
  const db = openDb(join(repo, '.aify-graph', 'graph.sqlite'));
  try { expect(db.all("SELECT file_path FROM nodes WHERE type = 'File' ORDER BY file_path").map((row) => row.file_path)).toEqual(IN); } finally { db.close(); }
});

it('★★★ so do a collection and a framework plugin', async () => {
  expect(enumerateFirstPartyFiles(repo, { exts: new Set(['.js']) }).files.sort()).toEqual(IN);
  expect((await walkFiles(repo, ['.js'])).map((file) => relPath(repo, file)).sort()).toEqual(IN);
});

it('★★★ a new folder and names git would quote are listed as changed, an ignored file in that folder is not', () => {
  write('new/add.js'); write('src/two words.js', '// edited\n'); write('src/größe.js', '// edited\n'); git('mv', 'app.js', 'main.js');
  expect(getDirtyFileEntriesSync(repo).map(({ path }) => path).sort()).toEqual(['app.js', 'main.js', 'new/add.js', 'src/größe.js', 'src/two words.js']);
});
