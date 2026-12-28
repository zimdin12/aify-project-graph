// The viewer shows the repository it was started for. A server that fell back to its own working folder would serve another
// project's source under this project's name, and every panel would look plausible.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDashboard } from '../../../mcp/stdio/dashboard/server.js';
import { openDb } from '../../../mcp/stdio/storage/db.js';

// Only the fixture holds this line, so a server that reads somewhere else cannot answer with it.
const CANARY = 'this line exists only in the fixture repo, never in the server cwd';
let repoRoot; let db; let running;

const indexed = (id, path) => db.run(
  `INSERT INTO nodes (id, type, label, file_path, start_line, end_line, language, confidence, extra)
   VALUES ($id, 'File', $id, $path, 1, 2, 'cpp', 1, '{}')`, { id, path });
const source = async (path) => (await fetch(`${running.url}/api/source?path=${path}&from=1&to=2`)).json();

beforeEach(async () => {
  repoRoot = mkdtempSync(join(tmpdir(), 'apg-dashroot-'));
  mkdirSync(join(repoRoot, '.aify-graph')); mkdirSync(join(repoRoot, 'src'));
  writeFileSync(join(repoRoot, 'src', 'probe.cpp'), `${CANARY}\nsecond line\n`);
  db = openDb(join(repoRoot, '.aify-graph', 'graph.sqlite'));
  running = await startDashboard({ db, port: 0, repoRoot });
});
afterEach(async () => {
  await new Promise((done) => running.server.close(done));
  db.close();
  rmSync(repoRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('the viewer reads the repository it was started for', () => {
  it('★★ serves that repository\'s bytes', async () => {
    indexed('probe', 'src/probe.cpp');
    const body = await source('src/probe.cpp');
    expect(body.error, JSON.stringify(body)).toBeUndefined();
    expect(body.lines?.[0]).toBe(CANARY);
  });

  it('★ refuses a path that leads out of it, even one the graph holds', async () => {
    indexed('outside', '../../../etc/passwd');
    const body = await source('../../../etc/passwd');
    expect(body.lines).toBeUndefined();
    expect(body.error).toBe('out_of_tree');
  });
});
