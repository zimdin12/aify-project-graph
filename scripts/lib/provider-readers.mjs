// Machine-facing dependencies shared by the one-shot queue client and the JSON-lines worker.
import { guardRepositoryFile } from './provider-paths.mjs';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveAnchor } from './anchor-resolver.mjs';
import { makeInstruments } from './provider-runtime.mjs';
import { readSubgraph } from './provider-subgraph.mjs';
import { readDeclarations } from './provider-lookups.mjs';
import { readCallers } from './provider-callers.mjs';
import { readUses } from './provider-uses.mjs';
import { readDocuments } from './provider-documents.mjs';
import { readLanguages } from './provider-languages.mjs';
import { readLive, READY_WAIT_MS } from './provider-live.mjs';

/** Git's object paths are top-level-relative even under git -C subfolder. Never expand a folder grant upwards. */
export function readProviderRepository(requestedRoot) {
  if (typeof requestedRoot !== 'string' || !isAbsolute(requestedRoot)) {
    return { ok: false, problem: 'repoRoot must be an absolute repository path', reasonCode: 'invalid_request' };
  }
  try {
    const repoRoot = realpathSync(requestedRoot);
    if (!statSync(repoRoot).isDirectory()) throw new Error('not a directory');
    const [topLevel, head] = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--show-toplevel', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n');
    if (realpathSync(topLevel) !== repoRoot) return { ok: false, problem: 'the granted folder must be the git top level; the provider will not expand the grant to its parent', reasonCode: 'repository_root_required' };
    return { ok: true, repoRoot, head };
  } catch {
    return { ok: false, problem: 'the granted repository or its HEAD could not be read', reasonCode: 'repository_unavailable' };
  }
}

async function invokeLive({ call, ...request }) {
  const { codeIntelReferences, codeIntelDefinitions } = await import('../../mcp/stdio/query/verbs/code_intel_live.js');
  // Naming the files to open disables automatic file prewarming. The server may still resolve project dependencies, but
  // the provider never opens an unguarded file: the query file is guarded, and callers guards the ones it adds.
  // The worker lives for days, so only the files a question names stay open.
  const guardedRequest = { warmupFiles: [request.file], onlyNamedOpen: true, ...request };
  if (call === 'references') return codeIntelReferences({ waitForReadyMs: READY_WAIT_MS, ...guardedRequest, acceptEvidenceContractVersion: 2 });
  if (call === 'definitions') return codeIntelDefinitions(guardedRequest);
  throw new Error('unknown live call');
}

/** Nothing is cached across repositories or commits. LSP session reuse stays with its existing owner. */
export function providerReaders({ repoRoot, head, invoke = invokeLive }) {
  const instruments = makeInstruments(repoRoot, { at: head });
  return {
    resolveItem: (item) => resolveAnchor({ item, deps: instruments }),
    readSubgraph: (request) => readSubgraph({ repoRoot, request, head }),
    readUses: (request) => readUses({ repoRoot, request, head }),
    readDocuments: (request) => readDocuments({ repoRoot, request, head }),
    readLanguages: () => readLanguages({ repoRoot, head }),
    readLookup: (call, request) => (call === 'callers' ? readCallers({ repoRoot, request, head, invoke }) : readDeclarations({ repoRoot, request, head })),
    readLive: (call, args) => readLive({ call, args, repoRoot, guardPath: guardRepositoryFile, invoke }),
  };
}
