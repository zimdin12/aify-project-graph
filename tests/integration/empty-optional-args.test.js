// Through the real stdio server: an optional field holding an empty value reaches the tool as if it were left
// out. GPT models send "", 0, false and [] for every optional field they do not mean to set.
//
// graph_watch carries both observed failures and needs no graph, so it is the probe here:
//   - debounceMs:0 used to start a watcher with NO debounce (0 passed the edge); it must get the 1500 ms default.
//   - action:"" on a running watcher must read its state and leave it running.
// Messages are sent one at a time and each answer awaited, because the server handles lines concurrently.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let repo;
beforeAll(() => { repo = mkdtempSync(join(tmpdir(), 'apg-empty-args-')); });
afterAll(() => { rmSync(repo, { recursive: true, force: true }); });

function openServer() {
  const child = spawn(process.execPath, ['mcp/stdio/server.js'], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg); waiting.delete(msg.id);
    }
  });
  let next = 1;
  const call = (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const watch = async (args) => {
    const msg = await call('tools/call', { name: 'graph_watch', arguments: { repo, ...args } });
    return JSON.parse(msg.result.content[0].text);
  };
  const close = () => new Promise((resolve) => { child.on('close', resolve); child.stdin.end(); });
  return { call, watch, close };
}

describe('empty optional arguments at the stdio edge', () => {
  it('debounceMs:0 starts the watcher with the default debounce, and action:"" leaves it running', async () => {
    const server = openServer();
    try {
      await server.call('initialize', {});
      const started = await server.watch({ action: 'start', debounceMs: 0 });
      if (started.status !== 'running') return; // platform without fs.watch: nothing to observe
      expect(started.debounceMs).toBe(1500);

      const checked = await server.watch({ action: '', debounceMs: 0 });
      expect(checked.status).toBe('running');
      expect(checked.running).toBe(true);
    } finally {
      await server.watch({ action: 'stop' });
      await server.close();
    }
  }, 30000);

  it('an explicit non-empty value still reaches the tool (the edge only removes empties)', async () => {
    const server = openServer();
    try {
      await server.call('initialize', {});
      const started = await server.watch({ action: 'start', debounceMs: 200 });
      if (started.status !== 'running') return;
      expect(started.debounceMs).toBe(200);
      const stopped = await server.watch({ action: 'stop' });
      expect(stopped.status).toBe('stopped');
    } finally {
      await server.watch({ action: 'stop' });
      await server.close();
    }
  }, 30000);
});
