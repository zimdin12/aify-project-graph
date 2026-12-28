// Settings written before December 2026 still start mcp/stdio/server.js. Whoever finds it there must be told what to do.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../helpers/instruction-surfaces.js';

const REQUEST = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`;
const start = (...args) => spawnSync(process.execPath, [join(ROOT, 'mcp', 'stdio', 'server.js'), ...args],
  { cwd: join(ROOT, 'tests'), encoding: 'utf8', input: REQUEST, timeout: 10_000 });

describe('the retired server', () => {
  it.each([[[]], [['--toolset=full']]])('says where agents ask now and how to remove it, and fails: %j', (args) => {
    const { status, stdout, stderr } = start(...args);
    expect(status).toBe(1);
    expect(stdout, 'nothing a client could take for an answer').toBe('');
    expect(stderr.trim().split('\n')).toHaveLength(1);
    expect(stderr).toContain('aify-dashboard');
  });

  it('names a part of install.md that is there', () => {
    const [, heading, guide] = start().stderr.match(/"([^"]+)" in (.+?install\.md)/u) ?? [];
    expect(readFileSync(guide, 'utf8')).toContain(`\n## ${heading}\n`);
  });
});
