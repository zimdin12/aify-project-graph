import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codeIntelReferences } from '../../../mcp/stdio/query/verbs/code_intel_live.js';
import { shutdownAllSessions } from '../../../mcp/stdio/code-intel/live.js';
import { DEPRECATED_EVIDENCE_FIELDS } from '../../../mcp/stdio/query/evidence-contract.js';

// ⭐ CONTROL 3 OF THE STEP 7.5 GATE, AND THE ONLY ONE THAT COULD NOT BE FAKED BY A UNIT TEST.
//
// The review was explicit that a predicate test is not enough here:
//
//     "a v1 reader against v2 refuses THROUGH THE REAL REQUEST/RESPONSE PATH, not through a unit
//      test of the predicate."
//
// The reason is the defect this whole step exists to fix. `canInterpretEvidence` passed 13 unit
// tests while having ZERO production callers — measured, against a positive control of 4 live
// sites for the producer stamp. Unit-testing a guard proves the guard; it says nothing about
// whether a payload emitted by the real verb ever reaches it.
//
// ⇒ So these drive the ACTUAL verb entry points, take the ACTUAL response, and hand it to a reader
// that understands only contract 1 — which is what an old MCP client is.

const fakeServer = path.resolve('tests/fixtures/code-intel/lsp/fake-lsp-server.mjs');
const spawnCfg = { command: process.execPath, args: [fakeServer], env: { ...process.env } };

let repo;
function tmpRepo() {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-negot-'));
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'clean.cpp'), 'void f(){}\n');
  return repo;
}

beforeEach(() => { repo = null; });
afterEach(async () => {
  try { await shutdownAllSessions(); } catch { /* ignore */ }
  if (repo) { try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* ignore */ } }
});

const refs = (root, accept) => codeIntelReferences({
  repoRoot: root, language: 'cpp', file: 'src/clean.cpp', line: 1, col: 6, spawn: spawnCfg,
  ...(accept === undefined ? {} : { acceptEvidenceContractVersion: accept }),
});

describe('negotiated contract, driven through the real references verb', () => {
  it('⭐ CONTROL 1 — an OLD client (no field) receives contract 1 WITH the deprecated booleans', async () => {
    const r = await refs(tmpRepo(), undefined);
    expect(r.status, 'positive control: the verb must actually answer').toBe('ok');
    expect(r.evidence.contractVersion).toBe(1);
    expect(r.evidence).toHaveProperty('degraded');
  });

  it('⭐ CONTROL 2 — a client that ASKS for 2 receives contract 2 with NEITHER boolean', async () => {
    const r = await refs(tmpRepo(), 2);
    expect(r.status).toBe('ok');
    expect(r.evidence.contractVersion).toBe(2);
    for (const field of Object.keys(DEPRECATED_EVIDENCE_FIELDS)) {
      expect(r.evidence, `contract 2 still carried ${field}`).not.toHaveProperty(field);
    }
  });

  it('⛔ CONTROL 4 — an unsupported version REFUSES the request, with no best-effort payload', async () => {
    for (const bad of [0, -1, 3, '2']) {
      const r = await refs(tmpRepo(), bad);
      expect(r.status, `requested=${JSON.stringify(bad)}`).toBe('error');
      expect(r.errors[0].code).toBe('unsupported_evidence_contract_version');
      expect(r, 'a refusal must not also return evidence').not.toHaveProperty('evidence');
      if (repo) { fs.rmSync(repo, { recursive: true, force: true }); repo = null; }
    }
  });
});
