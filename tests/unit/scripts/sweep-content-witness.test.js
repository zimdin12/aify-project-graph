import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { resolveAnchor } from '../../../scripts/lib/anchor-resolver.mjs';
import { makeInstruments } from '../../../scripts/lib/provider-runtime.mjs';

const script = fileURLToPath(new URL('../../../scripts/post-watch-signals.mjs', import.meta.url));
const content = '﻿<p>reserved</p>\r\n';
const version = 'apg-file-content-1';
const hash = (source) => createHash('sha256').update(JSON.stringify(source.replaceAll('\r\n', '\n'))).digest('hex');
const anchor = (path) => ({ kind: 'file', path, name: path });
const item = (watchId, path, stamp = null) => ({ watchId, anchor: anchor(path), stamp });
const witness = (commit) => ({ scope: 'whole-file-utf8-lf-v1', source: 'git-blob', commit, complete: true });

function fixture(root) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const write = (path, value) => writeFileSync(join(root, path), value);
  const commit = () => {
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  write('item.svelte', content);
  write('other.js', 'export function a() { return 1; }\n');
  write('README.md', '# Fixture\n\n[Source](./other.js)\n');
  git('add', '--all');
  return { git, write, commit, head: commit() };
}

function runSweep(root, port, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, APG_DASHBOARD_URL: `http://127.0.0.1:${port}`, APG_DASHBOARD_KEY: 'fixture',
        APG_DASHBOARD_PROJECT: 'proj', APG_DASHBOARD_HOST: 'test', APG_DASHBOARD_REPORTER: 'apg@test' },
    });
    const timer = setTimeout(() => child.kill(), 10_000);
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    child.once('error', reject);
    child.once('close', (exit) => { clearTimeout(timer); resolve({ exit, output }); });
  });
}

it('posts the reserved commit text and witness even when HEAD moves during reservation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'apg-witness-sweep-'));
  let server;
  try {
    const { git, write, commit, head } = fixture(root);
    const items = [item('first', 'item.svelte'), item('same', 'item.svelte', { stampVersion: version, hash: hash(content), commit: head }),
      item('changed', 'item.svelte', { stampVersion: version, hash: hash('old'), commit: head }), item('other', 'other.js'),
      item('doc', 'README.md'), { ...item('symbol', 'other.js'), anchor: { kind: 'symbol', path: 'other.js', name: 'a' } },
      item('missing', 'missing.svelte')];
    const posts = [];
    let advanced;
    server = createServer(async (request, response) => {
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
        response.setHeader('content-type', 'application/json');
        if (request.method === 'GET' && request.url.endsWith('/watch-set')) {
          response.end(JSON.stringify({ watchRevision: 'r', items }));
        } else if (request.url.endsWith('/sweeps')) {
          posts.push(body);
          write('item.svelte', '<p>new checkout</p>\n');
          git('add', '--all');
          advanced = commit();
          response.end(JSON.stringify({ sweepId: 1, predecessor: null, watchRevision: 'r', items }));
        } else {
          posts.push(body);
          response.end(JSON.stringify({ kind: 'applied' }));
        }
      } catch {
        response.writeHead(500).end();
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const dryRun = await runSweep(root, port, '--dry-run');
    expect(dryRun.exit, dryRun.output).toBe(0);
    expect(posts).toHaveLength(0);
    const run = await runSweep(root, port);
    expect(run.exit, run.output).toBe(0);
    expect(advanced).toBe(git('rev-parse', 'HEAD'));
    expect(advanced).not.toBe(head);
    expect(posts.map((body) => body.head)).toEqual([head, head]);
    const rows = Object.fromEntries(posts[1].results.map((row) => [row.watchId, row]));
    expect([rows.first.status, rows.same.status, rows.changed.status]).toEqual(['restamp', 'unchanged', 'changed']);
    for (const id of ['first', 'same', 'changed']) {
      expect(rows[id].stamp).toEqual({ hash: hash(content), stampVersion: version });
      expect(rows[id].stampWitness).toEqual(witness(head));
    }
    for (const [id, stampVersion] of [
      ['other', 'apg-file-structural-1'], ['doc', 'apg-doc-linkset-1'], ['symbol', 'apg-symbol-shape-1'],
    ]) {
      expect(rows[id].status).toBe('restamp');
      expect(rows[id].stamp.stampVersion).toBe(stampVersion);
      expect(rows[id].stampWitness).toBeUndefined();
    }
    expect(rows.missing.status).toBe('gone');
    expect(rows.missing.stampWitness).toBeUndefined();
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

it('witnesses only a complete regular blob with strict UTF-8 at the requested full commit', () => {
  const root = mkdtempSync(join(tmpdir(), 'apg-witness-blob-'));
  try {
    const { git, write, commit, head } = fixture(root);
    write('bad.svelte', Buffer.from([0xc3, 0x28]));
    git('add', 'bad.svelte');
    git('update-index', '--chmod=+x', 'item.svelte');
    const oid = git('rev-parse', `${head}:item.svelte`);
    git('update-index', '--add', '--cacheinfo', `120000,${oid},link.svelte`);
    git('update-index', '--add', '--cacheinfo', `160000,${head},gitlink.svelte`);
    const reserved = commit();
    const run = (path, opts) => resolveAnchor({ repoRoot: root, item: item('w', path), deps: makeInstruments(root, opts) });
    const good = run('item.svelte', { contentAt: reserved });
    expect(good.row.stamp).toEqual({ stampVersion: version, hash: hash(content) });
    expect(good.row.stampWitness).toEqual(witness(reserved));
    const legacy = run('item.svelte', {});
    expect(legacy.row.stamp).toEqual(good.row.stamp);
    expect(legacy.row.stampWitness).toBeUndefined();
    for (const path of ['bad.svelte', 'link.svelte', 'gitlink.svelte', '../item.svelte']) {
      const invalid = run(path, { contentAt: reserved });
      expect(invalid).toMatchObject({ kind: 'unwatched', row: { reasonCode: 'source_unreadable' } });
      expect(invalid.row.stampWitness).toBeUndefined();
    }
    expect(run('item.svelte', { contentAt: reserved.slice(0, 7) }).kind).toBe('unwatched');
    expect(run('item.svelte', { contentAt: '0'.repeat(reserved.length) }).kind).toBe('unwatched');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
