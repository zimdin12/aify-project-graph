import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import { LspClient } from '../../../mcp/stdio/code-intel/lsp-client.js';
import { resolveClangd, buildClangdSpawn, clangdTooOld } from '../../../mcp/stdio/code-intel/resolve-clangd.js';

describe('resolveClangd precedence', () => {
  const origEnv = process.env.APG_CLANGD;
  let existsSpy;

  beforeEach(() => { existsSpy = vi.spyOn(fs, 'existsSync'); });
  afterEach(() => {
    existsSpy.mockRestore();
    if (origEnv === undefined) delete process.env.APG_CLANGD;
    else process.env.APG_CLANGD = origEnv;
  });

  it('APG_CLANGD wins when set and the file exists', () => {
    process.env.APG_CLANGD = '/custom/clangd';
    existsSpy.mockImplementation(p => p === '/custom/clangd');
    const r = resolveClangd();
    expect(r).toEqual({ command: '/custom/clangd', source: 'env' });
  });

  it('ignores APG_CLANGD when the file does not exist', () => {
    process.env.APG_CLANGD = '/missing/clangd';
    existsSpy.mockReturnValue(false); // nothing exists
    const r = resolveClangd();
    expect(r.command).toBe('clangd');
    expect(r.source).toBe('path');
  });

  it('falls back to bare clangd on PATH when nothing else resolves', () => {
    delete process.env.APG_CLANGD;
    existsSpy.mockReturnValue(false);
    const r = resolveClangd();
    expect(r).toEqual({ command: 'clangd', source: 'path' });
  });

  it('prefers the win32 LLVM install when present (win32 only)', () => {
    if (process.platform !== 'win32') return;
    delete process.env.APG_CLANGD;
    existsSpy.mockImplementation(p => p === 'C:/Program Files/LLVM/bin/clangd.exe');
    const r = resolveClangd();
    expect(r).toEqual({ command: 'C:/Program Files/LLVM/bin/clangd.exe', source: 'win32-llvm' });
  });
});

describe('buildClangdSpawn', () => {
  let existsSpy;
  beforeEach(() => {
    existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    delete process.env.APG_CLANGD;
  });
  afterEach(() => existsSpy.mockRestore());

  it('emits L1 args with background-index ON and no --background-index=false', () => {
    const { command, args } = buildClangdSpawn({ projectRoot: '/r' });
    expect(command).toBe('clangd');
    expect(args).toContain('--background-index');
    expect(args).toContain('--pch-storage=memory');
    expect(args).toContain('-j=4');
    expect(args).toContain('--limit-results=2000');
    expect(args, 'clangd would cut at 1,000 without a word').toContain('--limit-references=0');
    expect(args).not.toContain('--background-index=false');
    expect(args.some(a => a.startsWith('--compile-commands-dir'))).toBe(false);
  });

});

describe('a clangd that is too old', () => {
  it.each([
    ['Debian clangd version 14.0.6', 14], ['clangd version 9.0.1-16.1ubuntu1 (tags/RELEASE_901/final)', 9],
    ['Debian clangd version 15.0.6', null], ['clangd version 23.1.4 (https://github.com/llvm/llvm-project abc)', null], ['WSL version: 2.6.1.0', null], [null, null],
  ])('%s', (line, old) => {
    expect(clangdTooOld(line)).toBe(old && `clangd ${old} is too old: version 15 or newer is needed`);
  });

  it('★★★ is named when the server does not start', async () => {
    const stops = { command: process.execPath, args: ['-e', 'process.exit(1)'], whyNotStarted: () => clangdTooOld('Debian clangd version 14.0.6') };
    await expect(new LspClient(stops).start()).rejects.toThrow('clangd 14 is too old: version 15 or newer is needed (LSP server exited');
  });
});
