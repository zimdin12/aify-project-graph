// Providers are registered under a name. The name decides who made a collection, not what the provider or its result says of
// itself, because a mislabelled collection spoils every later read.
import { describe, it, expect } from 'vitest';
import { registerProvider } from '../../../mcp/stdio/code-intel/providers/index.js';
import { runCollection } from '../../../mcp/stdio/code-intel/runner.js';

const PROVIDER_SLOT = 'cpp-clangd';
const LANGUAGE = 'cpp';
const repoRoot = process.cwd();

describe('a collection is filed under the provider that made it', () => {
  it('★★ a provider whose OBJECT identity disagrees with its slot is REJECTED', async () => {
    // dev's addendum: the fake has TWO identities — the instantiated object's `name` and
    // the `provider` field it writes into its own envelope. Only the envelope was checked,
    // so an object named `pyright` occupying the cpp-clangd slot left 3/3 GREEN. The
    // consumer was trusting a claim written by the thing being identified.
    //
    // ⇒ Production now rejects the disagreement rather than letting the provider
    // self-attest, and the SLOT is the authority — it is the one identity the provider
    // did not choose for itself.
    registerProvider(PROVIDER_SLOT, () => ({
      name: 'pyright', // lies about which slot it occupies
      version: 'fake 1.0',
      async collect() {
        return {
          schemaVersion: '0.2', collectionId: 'ci-liar', status: 'ok',
          provider: PROVIDER_SLOT, // envelope still claims the right slot
          providerVersion: 'fake 1.0 (test double)', projectRoot: repoRoot,
          language: LANGUAGE, repoCommit: 'abc1234', createdAt: new Date().toISOString(),
          operations: { requested: ['references'] }, records: [],
          session: { mode: 'full', indexReady: true },
        };
      },
    }));

    const res = await runCollection({ projectRoot: repoRoot, language: LANGUAGE, scope: 'all', operations: ['references'] });

    expect(JSON.stringify(res), 'the mismatch must be named, not silently accepted')
      .toMatch(/provider_identity_mismatch/);
  }, 30_000);

  it('★★ an ENVELOPE claiming a different provider is REJECTED — the sibling of the object check', async () => {
    // dev's D: disabling production's envelope-provider mismatch check left 18/18 green.
    // The OBJECT identity was pinned and the ENVELOPE identity was not, so a provider that
    // occupied the right slot and returned a collection labelled as someone else's passed
    // straight through — and a mislabelled collection poisons every later read.
    registerProvider(PROVIDER_SLOT, () => ({
      name: PROVIDER_SLOT,                 // honest about its slot
      version: 'fake 1.0',
      async collect() {
        return {
          schemaVersion: '0.2', collectionId: 'ci-envelope-liar', status: 'ok',
          provider: 'pyright',             // ...but labels the collection as another provider
          providerVersion: 'fake 1.0 (test double)', projectRoot: repoRoot,
          language: LANGUAGE, repoCommit: 'abc1234', createdAt: new Date().toISOString(),
          operations: { requested: ['references'] }, records: [],
          session: { mode: 'full', indexReady: true },
        };
      },
    }));

    const res = await runCollection({ projectRoot: repoRoot, language: LANGUAGE, scope: 'all', operations: ['references'] });

    expect(JSON.stringify(res), 'the envelope claim must be checked against the slot too')
      .toMatch(/provider_identity_mismatch/);
  }, 30_000);
});
