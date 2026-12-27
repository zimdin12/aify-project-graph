// Live LSP session manager — keeps a long-running LspClient per (language,
// projectRoot) so bounded inner-loop verbs (code_intel_references, etc.)
// don't pay clangd startup tax on every call. Singleton-per-key inside the
// MCP server process. A session unused for the idle window (APG_LSP_IDLE_MS, default 10 min) is shut down.
//
// Reference-pattern parity: matches agent-code-intel's "bounded clients on
// demand" — APG owns the lifecycle; hosts target one stable wrapper command.

import { AsyncLocalStorage } from 'node:async_hooks';
import { pathToFileURL } from 'node:url';
import { LspClient } from './lsp-client.js';
import { getBackend, normalizeLanguage } from './backends.js';
import { editedBetween } from './source-files.js';
import { syncOpenFiles } from './open-files.js';

const SESSIONS = new Map();
/** Sessions another one took the place of, until their server has ended. */
const RETIRED = new Set();
let retainers = 0;
// In-flight start promises, keyed the same as SESSIONS. Audit 2026-06-12: two
// concurrent verb calls for the same (language, projectRoot) both awaited
// client.start() and both SESSIONS.set — the loser's spawned server was
// overwritten in the map and never shut down (leaked clangd/tsserver/pyright).
// Dedup by parking concurrent callers on the first start's promise.
const STARTING = new Map();

function keyFor(language, projectRoot) { return `${language}:::${projectRoot}`; }

// ⛔ A LANGUAGE SERVER NOBODY IS USING IS SHUT DOWN. Sessions used to live until the MCP server exited. Measured
// 2026-10-04: three sessions on one C++ repo held 3 clangds (3.01 GB) after 120 idle seconds, and a clangd that
// exits gives its memory back. How long "unused" is depends on the machine, so it comes from configuration.
export const DEFAULT_IDLE_MS = 10 * 60_000;

/** The idle window: APG_LSP_IDLE_MS when it is a positive number, the default otherwise. PURE. */
export function idleMsFrom(env = process.env) {
  const n = Number(env?.APG_LSP_IDLE_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_IDLE_MS;
}

// (Re)starts a session's idle timer. When it fires, a session with a request still in flight gets a fresh window
// instead, because shutting a server down under a caller would turn its answer into an error. The timer does not
// keep the process alive.
function armIdle(key, session) {
  clearTimeout(session.idleTimer);
  if (retainers > 0) return;
  session.idleTimer = setTimeout(() => {
    if (session.calls > 0 || session.client.pending?.size > 0) { armIdle(key, session); return; }
    if (SESSIONS.get(key) === session) SESSIONS.delete(key);
    session.client.shutdown().catch(() => { /* already gone */ });
  }, idleMsFrom());
  session.idleTimer.unref?.();
}

/** The sessions the present call uses. A session counts its calls, so that one out of use ends after the last, not before. */
const CALL = new AsyncLocalStorage();

/** Make a verb of `answer` that lets go of the sessions it asked for when it has its answer. */
export function usingSessions(answer) {
  return async (...args) => {
    const used = new Set();
    try { return await CALL.run(used, () => answer(...args)); } finally {
      for (const session of used) {
        session.calls -= 1;
        if (session.calls === 0 && RETIRED.has(session)) end(session);
      }
    }
  };
}

function use(session) {
  const used = CALL.getStore();
  if (used && !used.has(session)) { used.add(session); session.calls += 1; }
  return session;
}

/** Whether a running session still fits what is on disk: its setup, for a backend that names one, and its stored index. */
function fits(session, now) {
  return session.setup === undefined || (now.setup === session.setup && (session.client.folder?.inputs.holds() ?? true));
}

/** Tell the server of the edits since the last question. */
async function bringUpToDate(session, { files }) {
  const edited = files && session.files ? editedBetween(session.files, files) : [];
  if (files) session.files = files;
  await syncOpenFiles(session);
  if (edited.length > 0) session.client.filesEdited(edited.map((file) => pathToFileURL(file).toString()));
}

/** Take a session out of use. It ends now, or with the last call that uses it. Resolves once it has ended, or at once when it goes on. */
async function retire(key, session) {
  if (SESSIONS.get(key) === session) SESSIONS.delete(key);
  clearTimeout(session.idleTimer);
  RETIRED.add(session);
  if (session.calls === 0) await end(session);
}

async function end(session) {
  const ended = session.client.dead ? null : new Promise((done) => { session.client.once('exit', done); });
  await session.client.shutdown().catch(() => { /* already gone */ });
  await ended;
  RETIRED.delete(session);
}

/**
 * Acquire (or start) a live LSP session for a language + project.
 * Options:
 *   spawn: { command, args } — override (used by tests with a fake LSP).
 */
export async function getLiveSession({ language, projectRoot, spawn } = {}) {
  if (!language || !projectRoot) throw new Error('getLiveSession: language and projectRoot required');
  const lang = normalizeLanguage(language);
  const key = keyFor(lang, projectRoot);
  const existing = SESSIONS.get(key);
  const now = existing && !existing.client.dead && existing.setup !== undefined ? getBackend(lang).setupOf(projectRoot) : {};
  // A crashed/exited client must never be handed back — evict and re-spawn.
  if (existing && !existing.client.dead && fits(existing, now)) {
    use(existing);
    armIdle(key, existing);
    await bringUpToDate(existing, now);
    return existing;
  }
  if (existing?.client.dead) SESSIONS.delete(key);

  // One that another call is starting may have an older setup than this call, so it is looked at like a running one.
  const inflight = STARTING.get(key);
  if (inflight) { await inflight; return getLiveSession({ language, projectRoot, spawn }); }

  const backend = spawn ? null : getBackend(lang);
  if (!spawn && !backend) {
    const err = new Error(`no language server registered for '${language}'`);
    err.code = 'language_unsupported';
    throw err;
  }

  const startPromise = (async () => {
    // First, so that a C++ server which nobody uses has given its index folder back.
    if (existing && !existing.client.dead) await retire(key, existing);
    const spawnCfg = spawn ?? backend.spawnFor(projectRoot);
    const client = new LspClient({
      ...spawnCfg,
      rootUri: pathToFileURL(projectRoot).toString(),
      ...(backend ? { timeoutMs: backend.coldTimeoutMs } : {})
    });
    // `warmedOnce` flips after the first diagnostics batch so cold sessions
    // get one longer warm-up (reference parity: cold servers return empty
    // first-call diagnostics) and warm sessions stay low-latency.
    // Plan #14 Step D: sticky degraded-references state per session.
    // Once references comes back degraded (cold_index, timeout, etc.) we
    // remember the cause until a later ready+exhaustive result clears it.
    // Subsequent technically-clean results in the degraded window carry a
    // warning so an agent doesn't bump confidence prematurely.
    const session = { language: lang, projectRoot, setup: spawnCfg.setup, files: spawnCfg.files, client, calls: 0, openedUris: new Set(), warmedOnce: false, referencesStickyDegraded: null };
    try {
      await client.start();
    } catch (err) {
      // Review-fix #2: preserve the binary name + original errno so the
      // error response upstream can render an actionable hint ("clangd not
      // on PATH; install via …") instead of a generic "language_server_
      // missing." The original ENOENT carries err.path = the binary name
      // and err.code = 'ENOENT' / 'EACCES' / etc.
      const binary = err?.path ?? spawnCfg?.command ?? language;
      const wrapped = new Error(`language_server_missing: ${binary} (${err?.code ?? 'spawn failed'}) — ${err?.message ?? ''}`.trim());
      wrapped.code = 'language_server_missing';
      wrapped.binary = binary;
      wrapped.originalCode = err?.code ?? null;
      wrapped.cause = err;
      throw wrapped;
    }
    SESSIONS.set(key, session);
    use(session);
    armIdle(key, session);
    // Self-evict on crash/exit so a dead session is never returned and the next
    // call re-spawns cleanly (client.dead is also checked above as a backstop).
    client.once('exit', () => { if (SESSIONS.get(key) === session) SESSIONS.delete(key); });
    return session;
  })();

  STARTING.set(key, startPromise);
  try {
    return await startPromise;
  } finally {
    STARTING.delete(key);
  }
}

/** The host worker owns session lifetime until stdin closes. Standalone MCP sessions keep their idle policy. */
export function retainLiveSessions() {
  retainers += 1;
  for (const session of SESSIONS.values()) clearTimeout(session.idleTimer);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    retainers -= 1;
    if (retainers === 0) for (const [key, session] of SESSIONS) armIdle(key, session);
  };
}

/**
 * The open language servers that are building their index, by their own reports. Ending one now loses that work. One that
 * hangs in the middle stays in this list, with the time it began, until it ends.
 */
export function indexingSessions() {
  return [...SESSIONS.values()].filter(({ client }) => !client.dead && client.indexingSince)
    .map(({ client, language, projectRoot }) => ({ repoRoot: projectRoot, language, since: client.indexingSince.toISOString() }));
}

export async function shutdownAllSessions() {
  const all = [...SESSIONS.values(), ...RETIRED];
  for (const session of all) clearTimeout(session.idleTimer);
  await Promise.all(all.map(end));
  SESSIONS.clear();
  RETIRED.clear();
}

export function _resetSessions() {
  for (const session of [...SESSIONS.values(), ...RETIRED]) clearTimeout(session.idleTimer);
  SESSIONS.clear();
  RETIRED.clear();
}
