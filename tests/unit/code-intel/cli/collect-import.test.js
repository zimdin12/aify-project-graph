// `apg code-intel collect <lang> --import` collects and imports in one command (#19).
//
// The documented path was two commands: `collect --json > file`, then scripts/import-code-intel.mjs. A redirect into a
// temp file is shell-specific, so it is no step the dashboard can print on every host. --import is a pass-through: it
// hands the envelope to importCodeIntelEnvelope, the same validated entry used by the file importer. The collector is
// stubbed with the checked-in v0.2 fixture; no language server starts in this tier.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCodeIntelCmd } from '../../../../mcp/stdio/code-intel/cli/code-intel-cmd.js';
import { importCodeIntelEnvelope } from '../../../../mcp/stdio/ingest/code-intel/importer.js';
import { indexedFixtureRepo } from '../../../helpers/indexed-fixture-repo.js';
import { run } from '../../../helpers/run-async.js';

const FIXTURE = fileURLToPath(new URL('../../../fixtures/code-intel/v02/cpp-basic-collection.json', import.meta.url));
const SCRIPT = fileURLToPath(new URL('../../../../scripts/import-code-intel.mjs', import.meta.url));
const envelope = () => JSON.parse(readFileSync(FIXTURE, 'utf8'));

const cleanups = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

async function repo() {
  const { root, cleanup } = await indexedFixtureRepo('apg-collect-import-');
  cleanups.push(cleanup);
  return root;
}

async function cmd(args, deps) {
  const out = [];
  const err = [];
  // Restore only these two: restoreAllMocks would also clear the call records of the deps' spies.
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; }),
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => { err.push(String(s)); return true; }),
  ];
  try {
    return { code: await runCodeIntelCmd(['collect', 'cpp', ...args], deps), out: out.join(''), err: err.join('') };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const sansPaths = ({ repoRoot, recordsPath, ...counts }) => counts;

describe('apg code-intel collect --import', () => {
  it('★★★ hands the original envelope to the file importer’s validated entry and imports the same records', async () => {
    const viaScript = await repo();
    const script = await run(process.execPath, [SCRIPT, viaScript, FIXTURE], { encoding: 'utf8', timeout: 120_000 });
    expect(script.status, script.stderr).toBe(0);
    const scriptCounts = JSON.parse(script.stdout);
    expect(scriptCounts.recordsImported, 'control: the fixture imports records through the script').toBeGreaterThan(0);

    const viaFlag = await repo();
    const collected = envelope();
    const collect = vi.fn(async () => collected);
    const importEnvelope = vi.fn(importCodeIntelEnvelope);
    const res = await cmd(['--project-root', viaFlag, '--scope', 'all', '--import'], { collect, importEnvelope });

    expect(res.code, res.err).toBe(0);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(importEnvelope, 'the file importer’s validated entry is the one that ran').toHaveBeenCalledTimes(1);
    expect(importEnvelope.mock.calls[0][0]).toBe(collected);
    expect(JSON.parse(res.out.slice(res.out.indexOf('{')))).toEqual(sansPaths(scriptCounts));
  }, 120_000);

  it('★★ refuses on a repository with no graph: imports nothing and creates no graph', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'apg-collect-import-bare-'));
    cleanups.push(() => rmSync(bare, { recursive: true, force: true }));
    const collect = vi.fn(async () => envelope());
    const importEnvelope = vi.fn(importCodeIntelEnvelope);
    const res = await cmd(['--project-root', bare, '--import'], { collect, importEnvelope });
    expect(res.code).toBe(2);
    expect(res.err).toMatch(/apg index/u);
    expect(collect).not.toHaveBeenCalled();
    expect(importEnvelope).not.toHaveBeenCalled();
    expect(existsSync(join(bare, '.aify-graph'))).toBe(false);
  });

  it('★★ a failed collection is not imported', async () => {
    const root = await repo();
    const importEnvelope = vi.fn(importCodeIntelEnvelope);
    const failed = { ...envelope(), status: 'error', records: [], errors: [{ code: 'provider_missing', message: 'no clangd' }] };
    const res = await cmd(['--project-root', root, '--import'], { collect: async () => failed, importEnvelope });
    expect(res.code).toBe(2);
    expect(res.err).toMatch(/collection failed, so nothing was imported/u);
    expect(importEnvelope).not.toHaveBeenCalled();
  });

  it('★★ refuses an invalid envelope through the same validator as the file command', async () => {
    const root = await repo();
    const invalid = envelope();
    invalid.records[0].kind = 'not-a-code-intel-kind';
    const res = await cmd(['--project-root', root, '--import'], { collect: async () => invalid });
    expect(res.code).toBe(2);
    expect(res.err).toMatch(/code-intel v0\.2 validation failed/u);
    expect(res.out).not.toContain('"recordsImported"');
  });

  it('★ --json with --import is refused before anything is collected', async () => {
    // An indexed repository, so the no-graph refusal cannot be what stops it.
    const root = await repo();
    const collect = vi.fn(async () => envelope());
    const res = await cmd(['--project-root', root, '--import', '--json'], { collect, importEnvelope: vi.fn() });
    expect(res.code).toBe(2);
    expect(collect).not.toHaveBeenCalled();
  });
});
