// Language-backend registry for the live LSP trust spine.
//
// Replaces the hardcoded `if (language === 'cpp')` in live.js. Each backend
// knows how to spawn its language server for a project root, its cold-start
// timeout, and the collection-provider key. `setupOf` is asked at every question:
// another `setup` than at the start means a new start, and the server is told
// which of `files` were edited. A backend without it notices by itself. The LspClient
// itself is generic (standard, capability-aware LSP), so a backend is just
// spawn + metadata.
//
// Provisioning: TS/Python servers are bundled npm deps resolved via
// resolveNodeBin (project-local → plugin-local → PATH), so the host needs no
// LSP config. C++ keeps detect-or-guide (clangd isn't an npm package).

import path from 'node:path';
import { LSP_LANGUAGE_BY_EXTENSION } from '../language-registry.js';
import { buildClangdSpawn, clangdSetup, clangdTooOld, clangdVersion, resolveClangd } from './resolve-clangd.js';
import { prepareCompileDb } from './compile-db.js';
import { nodeLspSpawn } from './node-bin.js';
import { fingerprint, sourceFiles, stateOf } from './source-files.js';

const CPP_COLD_TIMEOUT_MS = 45000;
const NODE_LSP_COLD_TIMEOUT_MS = 30000;

function cppDatabase(projectRoot) {
  try { return prepareCompileDb({ projectRoot }); } catch { return null; }
}

/**
 * clangd reads a file again only at its start, or while the file is open, and ignores a notice. So an edit means a new start:
 * its index folder knows which files count. Without such a folder every C++ file of the project does.
 */
function cppSetupOf(projectRoot, compileDb = cppDatabase(projectRoot)) {
  const { setup, hasFolder } = clangdSetup({ compileDb });
  return { setup: hasFolder ? setup : `${setup} ${fingerprint(sourceFiles(projectRoot, 'cpp'))}` };
}

function cppSpawnFor(projectRoot) {
  const compileDb = cppDatabase(projectRoot);
  return { ...cppSetupOf(projectRoot, compileDb), ...buildClangdSpawn({ projectRoot, compileDb }) };
}

function tsSpawnFor(projectRoot) {
  return nodeLspSpawn({ pkgName: 'typescript-language-server', binName: 'typescript-language-server', args: ['--stdio'], projectRoot });
}

/** pyright lists the project's files first, and logs this when it is done. A references answer before that lacks files. */
const PYRIGHT_LISTED_FILES = /^(?:Found (\d+) source files?|No source files found\.)$/u;

export function pythonSpawnFor(projectRoot) {
  return { ...nodeLspSpawn({ pkgName: 'pyright', binName: 'pyright-langserver', args: ['--stdio'], projectRoot }), readyMessage: PYRIGHT_LISTED_FILES };
}

/**
 * pyright takes a notice that a file was edited, at once. A new file it takes up a little later, and says so only when it
 * does not exclude the file, so nobody can wait for that: other files mean a new start, which ends with a message. So do
 * other settings, which decide what it reads.
 */
function pythonSetupOf(projectRoot) {
  const files = sourceFiles(projectRoot, 'python');
  const settings = ['pyrightconfig.json', 'pyproject.toml'].map((name) => `${name} ${stateOf(path.join(projectRoot, name))}`);
  return { files, setup: fingerprint([...files.keys(), ...settings]) };
}

// language → backend descriptor.
const BACKENDS = {
  cpp: { language: 'cpp', spawnFor: cppSpawnFor, setupOf: (projectRoot) => cppSetupOf(projectRoot), coldTimeoutMs: CPP_COLD_TIMEOUT_MS, providerName: 'cpp-clangd' },
  typescript: { language: 'typescript', spawnFor: tsSpawnFor, coldTimeoutMs: NODE_LSP_COLD_TIMEOUT_MS, providerName: 'ts-langserver' },
  python: { language: 'python', spawnFor: (projectRoot) => ({ ...pythonSetupOf(projectRoot), ...pythonSpawnFor(projectRoot) }), setupOf: pythonSetupOf, coldTimeoutMs: NODE_LSP_COLD_TIMEOUT_MS, providerName: 'pyright' },
};

// Aliases an agent / file-extension inference might produce.
const LANG_ALIASES = { js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', 'c++': 'cpp', cc: 'cpp', cxx: 'cpp', c: 'cpp' };

export function normalizeLanguage(language) {
  const l = String(language || '').trim().toLowerCase();
  const aliased = LANG_ALIASES[l] || l;
  // JS shares the TypeScript server.
  return aliased === 'javascript' ? 'typescript' : aliased;
}

export function getBackend(language) {
  return BACKENDS[normalizeLanguage(language)] || null;
}

/** Is a server for `language` that we can use on this machine? Starts a process only for a clangd found by name on PATH. */
export function serverInstalled(language, projectRoot) {
  const backend = getBackend(language);
  if (backend === null) return false;
  if (backend.language === 'cpp') {
    const { command, source } = resolveClangd();
    if (source !== 'path') return true;
    const version = clangdVersion(command);
    return version !== null && clangdTooOld(version) === null;
  }
  return backend.spawnFor(projectRoot).command === process.execPath;
}

// ext -> language server family; one table for every surface (#7).
const EXT_TO_LANG = LSP_LANGUAGE_BY_EXTENSION;

// Infer the backend language from a file path's extension. Returns null when the
// extension maps to no backend (caller keeps its explicit/default language).
export function inferLanguage(file) {
  if (!file) return null;
  const m = /\.[A-Za-z0-9]+$/.exec(String(file));
  if (!m) return null;
  return EXT_TO_LANG[m[0].toLowerCase()] || null;
}

/**
 * The language server a live query drives: the caller's explicit language, else the one the file's extension maps to.
 * Null when neither names one (#6). There is no default: a `.svelte`, `.glsl` or `.php` file used to start clangd and
 * come back with C++ answers about a file that is not C++.
 */
export function liveLanguageFor({ language, file }) {
  return language || inferLanguage(file) || null;
}

/** The refusal for a file `liveLanguageFor` could not place, naming its extension and what is supported. */
export function unmappedFileMessage(file) {
  const ext = /\.[A-Za-z0-9]+$/.exec(String(file ?? ''))?.[0] ?? '(no extension)';
  return `no language server handles ${ext} files (${file}); the live verbs drive ${Object.keys(BACKENDS).join(', ')}, `
    + 'chosen by extension or by an explicit language';
}

export { BACKENDS };
