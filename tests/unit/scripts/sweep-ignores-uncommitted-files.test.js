// The real sweep and reconfirm commands, run in a folder full of uncommitted work, against a stand-in dashboard.
//
// The sweep used to stop (exit 4) when anything was uncommitted, untracked files included. One untracked folder stopped
// a project's sweeps for 12 days, so the dashboard kept showing a node whose file was gone. Both commands now answer
// for the commit, so what they say must be the same with and without the mess.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';

const SCRIPTS = resolve(__dirname, '../../../scripts');
const anchors = [
  ['edited', { kind: 'file', path: 'src/edited.js' }],
  ['edited-symbol', { kind: 'symbol', path: 'src/edited.js', name: 'kept' }],
  ['deleted', { kind: 'module', path: 'src/deleted.js' }],
  ['doc', { kind: 'file', path: 'README.md' }],
  ['ui', { kind: 'file', path: 'ui.svelte' }],
  ['untracked', { kind: 'file', path: 'src/untracked.js' }],
];
let root;
let head;
let server;
let port;
let items;
let received;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'apg-dirty-sweep-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'edited.js'), 'export function kept(a) { return a; }\n');
  writeFileSync(join(root, 'src', 'deleted.js'), 'export function b() {}\n');
  writeFileSync(join(root, 'README.md'), '# Doc\n\n[code](src/edited.js)\n');
  writeFileSync(join(root, 'ui.svelte'), '<p>one</p>\n');
  git('add', '--all');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'one');
  head = git('rev-parse', 'HEAD');
  server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const answer = (value) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)); };
    if (request.url.endsWith('/watch-set')) answer({ watchRevision: 'r', items });
    else if (request.url.endsWith('/sweeps')) answer({ sweepId: 1, predecessor: null, watchRevision: 'r', items });
    else { received.push(body); answer({ kind: 'applied', settled: [] }); }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  port = server.address().port;
});
afterAll(async () => {
  await new Promise((done) => server.close(done));
  rmSync(root, { recursive: true, force: true });
});

function run(script, ...args) {
  received = [];
  const child = spawn(process.execPath, [join(SCRIPTS, script), ...args], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, APG_DASHBOARD_URL: `http://127.0.0.1:${port}`, APG_DASHBOARD_KEY: 'fixture', APG_DASHBOARD_ENV: '',
      APG_DASHBOARD_PROJECT: 'proj', APG_DASHBOARD_HOST: 'test', APG_DASHBOARD_REPORTER: 'apg@test' },
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  return new Promise((done) => child.on('close', (exit) => done({ exit, output, received })));
}
const statuses = (body) => Object.fromEntries(body.results.map((row) => [row.watchId, row.status]));

it('answers for the commit whatever is uncommitted, and a reconfirmed baseline reads unchanged on the next sweep', async () => {
  items = anchors.map(([watchId, anchor]) => ({ watchId, anchor: { name: anchor.path, ...anchor }, stamp: null }));
  const clean = await run('post-watch-signals.mjs');
  expect(clean.exit, clean.output).toBe(0);
  expect(statuses(clean.received[0])).toEqual({
    edited: 'restamp', 'edited-symbol': 'restamp', deleted: 'restamp', doc: 'restamp', ui: 'restamp', untracked: 'gone',
  });

  writeFileSync(join(root, 'src', 'edited.js'), 'export function renamed(a, b, c) { return other(a); }\n');
  rmSync(join(root, 'src', 'deleted.js'));
  writeFileSync(join(root, 'README.md'), '# Doc\n\n[elsewhere](src/untracked.js)\n');
  writeFileSync(join(root, 'ui.svelte'), '<p>two</p>\n');
  writeFileSync(join(root, 'src', 'untracked.js'), 'export function u() {}\n');

  const dirty = await run('post-watch-signals.mjs');
  expect(dirty.exit, dirty.output).toBe(0);
  expect(dirty.received[0].head).toBe(head);
  expect(dirty.received[0]).toEqual(clean.received[0]);

  const named = anchors.map(([watchId]) => watchId).filter((id) => id !== 'untracked');
  const reconfirm = await run('reconfirm-anchor.mjs', ...named.flatMap((id) => ['--watch', id]));
  expect(reconfirm.exit, reconfirm.output).toBe(0);
  expect(reconfirm.received).toHaveLength(named.length);
  const baselines = reconfirm.received.map((body) => body.stamp);
  items = items.map((item) => (named.includes(item.watchId) ? { ...item, stamp: baselines[named.indexOf(item.watchId)] } : item));
  const after = await run('post-watch-signals.mjs');
  expect(after.exit, after.output).toBe(0);
  expect(statuses(after.received[0])).toEqual({
    edited: 'unchanged', 'edited-symbol': 'unchanged', deleted: 'unchanged', doc: 'unchanged', ui: 'unchanged', untracked: 'gone',
  });

  // CONTROL: committing the same edits does change the answers, so `unchanged` above was not a reader that sees nothing.
  execFileSync('git', ['-C', root, 'add', '--all']);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'two']);
  const committed = await run('post-watch-signals.mjs');
  expect(statuses(committed.received[0])).toEqual({
    edited: 'changed', 'edited-symbol': 'gone', deleted: 'gone', doc: 'changed', ui: 'changed', untracked: 'restamp',
  });
}, 60_000);
