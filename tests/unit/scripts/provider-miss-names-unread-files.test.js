// A callers question from the dashboard says when the name is in files this graph does not read.
//
// On a project written mostly in GDScript, which has no extractor here, the answer for a real function and for an
// invented one were the same, and an agent read both as "it does not exist".
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { occurrencesInUnreadFiles, unreadFilesNote } from '../../../mcp/stdio/query/unread-files.js';
import { readIndexedCallers } from '../../../scripts/lib/provider-lookups.mjs';
import { exec } from '../../helpers/run-async.js';

let root;
let head;
let clubBlob;
const git = async (...args) => (await exec('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' })).trim();
const callers = (symbol) => readIndexedCallers({ repoRoot: root, head, request: { symbol, file: null, qualified: true, limit: 10 } });

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'apg-unread-'));
  mkdirSync(join(root, 'game'));
  writeFileSync(join(root, 'tool.js'), 'export function keeper() { return 1; }\nexport function user() { return keeper(); }\n');
  writeFileSync(join(root, 'game', 'ball.lua'), 'extends Node\n\nfunc launch_ball(power):\n\treturn power\n');
  writeFileSync(join(root, 'game', 'club.lua'), 'func swing():\n\tball.launch_ball(3)\n\tball.launch_ball(4)\n');
  writeFileSync(join(root, 'README.md'), 'Only the readme says documented_name.\n');
  await git('init', '-q');
  writeFileSync(join(root, '.git', 'info', 'exclude'), '.aify-graph/\n');
  await git('add', '--all');
  await git('commit', '-qm', 'one');
  head = await git('rev-parse', 'HEAD');
  clubBlob = await git('rev-parse', 'HEAD:game/club.lua');
  await ensureFresh({ repoRoot: root });
}, 120_000);
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const NOTE = /NOT INDEXED HERE: "launch_ball" occurs in 2 files this graph does not read \(2 \.lua\), first game\/ball\.lua:3\./u;

it('the refusal names the unread files that hold the name, and nothing for an invented name', () => {
  expect(callers('launch_ball')).toMatchObject({ ok: false, reasonCode: 'not_in_index', problem: expect.stringMatching(NOTE) });
  expect(callers('invented_name')).toMatchObject({ ok: false, reasonCode: 'not_in_index', problem: expect.not.stringMatching(/NOT INDEXED/u) });
});

it('CONTROL: a name the graph has is answered as before', () => {
  expect(callers('keeper')).toMatchObject({ ok: true, value: { links: [{ name: 'user', path: 'tool.js', line: 2 }] } });
});

it('a mention in a document is not reported: documents are read, and a mention there is not code', () => {
  expect(unreadFilesNote(root, 'documented_name', head)).toBe('');
});

it('a qualified name is searched by its last part; a path or a very short name is not searched', () => {
  expect(unreadFilesNote(root, 'Ball.launch_ball', head)).toMatch(NOTE);
  expect(unreadFilesNote(root, 'game/ball.lua', head)).toBe('');
  expect(unreadFilesNote(root, 'ai', head)).toBe('');
});

it('it answers for the commit, not for what is lying in the folder', () => {
  writeFileSync(join(root, 'game', 'new.lua'), 'func fresh_name():\n\tpass\n');
  try { expect(unreadFilesNote(root, 'fresh_name', head)).toBe(''); } finally { rmSync(join(root, 'game', 'new.lua')); }
});

it('a search that could not run is null, not an empty result', () => {
  expect(occurrencesInUnreadFiles(root, 'launch_ball', '0'.repeat(40))).toBeNull();
  expect(occurrencesInUnreadFiles(root, 'invented_name', head)).toEqual([]);
  // Git also ends as if nothing matched when it could not read one of the files.
  const broken = join(root, '..', `${basename(root)}-broken`);
  cpSync(root, broken, { recursive: true });
  try {
    rmSync(join(broken, '.git', 'objects', clubBlob.slice(0, 2), clubBlob.slice(2)), { force: true });
    expect(occurrencesInUnreadFiles(broken, 'invented_name', head)).toBeNull();
  } finally { rmSync(broken, { recursive: true, force: true }); }
});
