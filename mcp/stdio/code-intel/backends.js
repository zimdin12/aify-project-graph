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
import { buildClangdSpawn, clangdSetup, clangdVersion, resolveClangd } from './resolve-clangd.js';
import { prepareCompileDb } from './compile-db.js';
import { nodeLspSpawn } from './node-bin.js';
import { fingerprint, sourceFiles, stateOf, statesOf } from './source-files.js';

const CPP_COLD_TIMEOUT_MS = 45000;
const NODE_LSP_COLD_TIMEOUT_MS = 30000;

function cppDatabase(projectRoot) {
  try { return prepareCompileDb({ projectRoot }); } catch { return null; }
}

/**
 * An edit counts as another setup: clangd reads a file again only at its start, or while the file is open, and ignores a
 * notice. `named` are the names in the includes, and `hidden` the files with such a name in an ignored folder, such as a
 * header that a build generates.
 */
function cppSetupOf(projectRoot, { named, hidden = [] } = {}) {
  return { setup: cppSetup(cppDatabase(projectRoot), new Map([...sourceFiles(projectRoot, 'cpp', named), ...statesOf(hidden)])) };
}

const cppSetup = (compileDb, files) => `${clangdSetup({ compileDb })} ${fingerprint(files)}`;

function cppSpawnFor(projectRoot) {
  const compileDb = cppDatabase(projectRoot);
  const before = sourceFiles(projectRoot, 'cpp');
  const start = buildClangdSpawn({ projectRoot, compileDb });
  const { states = before, named = new Set() } = start.folder ?? {};
  const open = sourceFiles(projectRoot, 'cpp', named);
  const hidden = [...states.keys()].filter((file) => named.has(path.basename(file).toLowerCase()) && !open.has(file));
  // With their states from before the start: an edit since then makes the next question start again.
  return { ...start, named, hidden, setup: cppSetup(compileDb, new Map([...open.keys(), ...hidden].map((file) => [file, states.get(file) ?? null]))) };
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
  cpp: { language: 'cpp', spawnFor: cppSpawnFor, setupOf: cppSetupOf, coldTimeoutMs: CPP_COLD_TIMEOUT_MS, providerName: 'cpp-clangd' },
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

/** Is the server for `language` on this machine? Starts a process only for a clangd found by name on PATH. */
export function serverInstalled(language, projectRoot) {
  const backend = getBackend(language);
  if (backend === null) return false;
  if (backend.language === 'cpp') {
    const { command, source } = resolveClangd();
    return source !== 'path' || clangdVersion(command) !== null;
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
