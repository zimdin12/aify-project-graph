// Which open language servers are building their index, by their own reports and by no clock (aify-env#97).
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _resetSessions, getLiveSession, indexingSessions, shutdownAllSessions } from '../../../mcp/stdio/code-intel/live.js';

const spawn = { command: process.execPath, args: [resolve('tests/fixtures/code-intel/lsp/fake-lsp-server.mjs')] };
const report = ({ client }, kind, token = 'index') => client._handleProgress({ token, value: { kind } });
let repo;
let session;
beforeEach(async () => {
  _resetSessions();
  repo = mkdtempSync(join(tmpdir(), 'apg-indexing-'));
  session = await getLiveSession({ language: 'cpp', projectRoot: repo, spawn });
});
afterEach(async () => { await shutdownAllSessions(); rmSync(repo, { recursive: true, force: true }); });

it('names a server from its first report to its last, with the time it began', () => {
  expect(indexingSessions(), 'nothing reported yet').toEqual([]);
  report(session, 'begin');
  const [building] = indexingSessions();
  expect(building).toEqual({ repoRoot: repo, language: 'cpp', since: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/u) });
  report(session, 'begin', 'second'); report(session, 'report'); report(session, 'end');
  expect(indexingSessions(), 'one part is still open, and the time stays').toEqual([building]);
  report(session, 'end', 'second');
  expect(indexingSessions()).toEqual([]);
});

it('names no server that ended in the middle of its index', async () => {
  report(session, 'begin');
  expect(indexingSessions()).toHaveLength(1);
  const exited = new Promise((done) => { session.client.once('exit', done); });
  session.client.proc.kill();
  await exited;
  expect(indexingSessions()).toEqual([]);
});
