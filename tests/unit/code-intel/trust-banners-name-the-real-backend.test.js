// An answer names the language server that gave it. The names come from the registry in backends.js, never from a second
// list: a TypeScript answer once said "clangd", and another place called ts-langserver "tsserver".
import { describe, it, expect } from 'vitest';
import { BACKENDS } from '../../../mcp/stdio/code-intel/backends.js';
import { backendNameFor } from '../../../mcp/stdio/code-intel/provenance.js';
import { backendForCollection } from '../../../mcp/stdio/query/lsp-evidence.js';

describe('trust banners name the backend that actually answered', () => {
  it('★★★ THE CENTRAL PIN: banner literals elsewhere match the registry', () => {
    // Six assertions in three other files spell the C++ provider name inside regex literals. Rather
    // than convert each to a template — regex surgery for no gain — this pins the value once. If the
    // registry name ever changes, THIS fails and names the reason, instead of six opaque regexes
    // failing somewhere else. It is the producer checking the copies.
    expect(BACKENDS.cpp.providerName).toBe('cpp-clangd');
    expect(BACKENDS.typescript.providerName).toBe('ts-langserver');
    expect(BACKENDS.python.providerName).toBe('pyright');
  });

  it('★★★ every registered backend maps to ITS OWN name, harvested from BACKENDS', () => {
    const langs = Object.keys(BACKENDS);
    expect(langs.length, 'no backends — the assertion would be vacuous').toBeGreaterThan(1);
    for (const lang of langs) expect(backendNameFor(lang)).toBe(BACKENDS[lang].providerName);
  });

  it('★★★ the names are DISTINCT — one string for all would satisfy nothing else here', () => {
    const produced = Object.keys(BACKENDS).map(backendNameFor);
    expect(new Set(produced).size).toBe(produced.length);
  });

  it('★★★ an unknown language does NOT inherit clangd', () => {
    // Fail closed: the banner must not assert a toolchain it cannot support. The old code defaulted
    // `lang` to 'cpp', so an unlabelled collection claimed a C++ toolchain on a trust surface.
    expect(backendNameFor('zzq-not-a-language')).not.toContain('clangd');
    expect(backendNameFor(undefined)).not.toContain('clangd');
  });

  it('★★★ a compile DB identifies the backend when no language was recorded', () => {
    // ⛔ THIS CLAUSE WAS UNTESTED AND I HAD JUSTIFIED IT WITH A FALSE STORY. I wrote that a test
    // caught me removing it; the failure I was chasing came from a different line entirely, and a
    // mutant proved it — deleting the clause broke nothing. It survives because the reasoning holds
    // on its own: only C++ has a compile DB, so a recorded hash identifies the backend. Now checked.
    expect(backendForCollection({ compileDbHash: 'deadbeef' })).toBe(BACKENDS.cpp.providerName);
  });

  it('★★★ and with neither a language nor a compile DB it says UNKNOWN, not clangd', () => {
    // The original defaulted to cpp here, asserting a toolchain on a trust surface with no evidence.
    expect(backendForCollection({})).toBe('unknown-provider');
    expect(backendForCollection(null)).toBe('unknown-provider');
  });

  it('★★ an explicit language always wins over the compile-DB inference', () => {
    expect(backendForCollection({ language: 'typescript', compileDbHash: 'deadbeef' }))
      .toBe(BACKENDS.typescript.providerName);
  });
});
