// What both dashboard-provider entry points need from the machine they run on: configuration, the real
// instruments, and the commit being described. One owner, so the sweep and the reconfirm cannot drift apart —
// if they resolved an anchor differently, a baseline set by one would never match a comparison by the other,
// and every sweep after a reconfirm would read as `changed` or `restamp` for a reason nobody could see.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractFile } from '../../mcp/stdio/ingest/extractors/generic.js';
import { getLanguageConfig } from '../../mcp/stdio/ingest/languages/index.js';
import { fileStructuralFingerprint } from '../../mcp/stdio/ingest/fingerprint.js';
import { scanDocReferences } from '../../mcp/stdio/analysis/doc-links.js';
import { isDocument } from '../../mcp/stdio/ingest/sweep.js';
import { SIZE_CAP_BYTES } from './anchor-resolver.mjs';
import { repoRelativeProblem } from './provider-paths.mjs';

/**
 * The real instruments, wired to the resolver's injection points, reading one COMMIT of one repository.
 *
 * ⚠ EVERY ONE OF THESE IS THE PRODUCTION PATH, not a re-implementation. `isDocument` is imported from
 * `sweep.js`, where the indexer's own copy lives, because a second list of document extensions is a defect
 * with a delay on it.
 *
 * ⛔ THE COMMIT, NEVER THE FOLDER. A stamp names a commit, so it is read from that commit. The sweep used to read
 * the folder and refuse to run when anything was uncommitted: one untracked folder stopped a project's sweeps for
 * 12 days, and a real project has such files most of the time.
 *
 * @param at    the commit to read
 * @param paths every file the caller will ask about. Given, they are read at once with a fixed number of git
 *              processes; without it, each file is looked up as it is asked for, two processes at a time.
 */
export function makeInstruments(repoRoot, { at, paths }) {
  if (typeof at !== 'string' || at === '') throw new Error('makeInstruments needs the commit to read');
  return {
    languageOf: (relPath) => getLanguageConfig(relPath),
    isDocument: (relPath) => isDocument(relPath),
    extract: ({ relPath, source, config }) => extractFile({ filePath: relPath, source, config }),
    fileFingerprint: (extracted) => fileStructuralFingerprint(extracted),
    docReferences: (source) => scanDocReferences(source),
    ...commitSource(repoRoot, at, paths),
  };
}

// Paths are relative to `repoRoot`, which may be a folder inside a repository: `ls-tree` without `--full-tree` reads
// them that way, where a `<commit>:<path>` name would not.
function commitSource(repoRoot, at, paths) {
  const git = (args, options) => execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, ...options,
  });
  let pinned;
  const commit = () => (pinned ??= git(['rev-parse', '--verify', '--end-of-options', `${at}^{commit}`]).trim());
  // A git failure here throws out of makeInstruments: a commit that cannot be read is not a verdict on each anchor.
  const { entryAt, bytesOf } = paths === undefined ? oneAtATime(git, commit) : allAtOnce(git, commit(), paths);
  // Null when the commit holds no such path. A folder or a submodule is there without being a file, so it throws:
  // answering "absent" for it would report a deletion that never happened.
  const fileAt = (relPath) => {
    const path = String(relPath).replaceAll('\\', '/');
    if (repoRelativeProblem(path) !== null) throw new Error('not a repository-relative path');
    const entry = entryAt(path);
    if (entry !== null && entry.type !== 'blob') throw new Error('the path is not a file at this commit');
    return entry;
  };
  return {
    readSource: (relPath) => {
      const entry = fileAt(relPath);
      if (entry === null) throw new Error('the file is not in this commit');
      return bytesOf(entry).toString('utf8');
    },
    isPresent: (relPath) => fileAt(relPath) !== null,
    observeContent: (path) => {
      if (repoRelativeProblem(path) !== null) throw new Error('invalid content path');
      const head = commit();
      if (head !== at || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(head)) {
        throw new Error('content observation requires the full reserved commit');
      }
      const entry = fileAt(path);
      if (entry === null) return null;
      if (!/^100(?:644|755)$/u.test(entry.mode)) throw new Error('not a regular file');
      return { source: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytesOf(entry)), commit: head };
    },
    where: `commit ${String(at).slice(0, 12)}`,
  };
}

/** Two git processes per file: right for a request that names a few anchors. */
function oneAtATime(git, commit) {
  return {
    entryAt: (path) => exactTreeEntry(
      git(['--literal-pathspecs', 'ls-tree', '-z', commit(), '--', path]), path,
    ),
    bytesOf: ({ oid }) => git(['cat-file', 'blob', oid], { encoding: 'buffer' }),
  };
}

/** Three git processes for any number of files: the commit's tree, the wanted blobs' sizes, then their bytes. */
function allAtOnce(git, head, paths) {
  const tree = new Map();
  for (const record of git(['ls-tree', '-r', '-t', '-z', head]).split('\0').slice(0, -1)) {
    const row = parseTreeRecord(record);
    tree.set(row.path, row);
  }
  if (tree.size === 0) throw new Error(`git listed nothing at ${head}`);
  const wanted = new Set(paths.map((path) => tree.get(String(path).replaceAll('\\', '/')))
    .filter((entry) => entry?.type === 'blob').map((entry) => entry.oid));
  const ask = (format, oids, options) => git(['cat-file', format], {
    input: Buffer.from(oids.map((oid) => `${oid}\n`).join('')), ...options,
  });
  const sizes = new Map(wanted.size === 0 ? [] : ask('--batch-check', [...wanted]).trimEnd().split('\n').map((line) => {
    const row = /^([a-f0-9]+) blob (\d+)$/u.exec(line);
    if (!row) throw new Error('git could not size a blob its own tree names');
    return [row[1], Number(row[2])];
  }));
  // A file over the cap is refused by its size, so an anchored video is never read into memory.
  const readable = [...sizes].filter(([, size]) => size <= SIZE_CAP_BYTES);
  const total = readable.reduce((sum, [oid, size]) => sum + size + oid.length + 32, 0);
  const blobs = readable.length === 0 ? new Map()
    : parseBlobs(ask('--batch', readable.map(([oid]) => oid), { encoding: 'buffer', maxBuffer: total }), readable);
  return {
    entryAt: (path) => tree.get(path) ?? null,
    bytesOf: ({ oid }) => {
      if (sizes.get(oid) > SIZE_CAP_BYTES) throw Object.assign(new Error('over the size cap'), { reasonCode: 'too_large' });
      if (!blobs.has(oid)) throw new Error('this file was not among the paths read');
      return blobs.get(oid);
    },
  };
}

// `<oid> blob <size>\n<bytes>\n` per object, in the order asked. Anything else means the bytes cannot be trusted.
function parseBlobs(output, asked) {
  const blobs = new Map();
  let at = 0;
  for (const [oid, size] of asked) {
    const header = Buffer.from(`${oid} blob ${size}\n`);
    const start = at + header.length;
    if (!output.subarray(at, start).equals(header) || output[start + size] !== 0x0a) {
      throw new Error('git returned a blob stream that does not match what was asked');
    }
    blobs.set(oid, output.subarray(start, start + size));
    at = start + size + 1;
  }
  if (at !== output.length) throw new Error('git returned more blobs than were asked for');
  return blobs;
}

// Empty output from a successful lookup is absence. A failed Git command or unexpected output
// cannot establish it.
function exactTreeEntry(output, path) {
  if (output === '') return null;
  // A single record has exactly one NUL, at the end. The requested path must be that record's path.
  const entry = output.endsWith('\0') ? parseTreeRecord(output.slice(0, -1)) : null;
  if (entry?.path !== path) throw new Error('invalid exact Git tree lookup result');
  return entry;
}

function parseTreeRecord(record) {
  const row = /^([0-7]{6}) (blob|tree|commit) ([a-f0-9]+)\t([^\0]+)$/u.exec(record);
  if (!row) throw new Error('invalid Git tree record');
  return { mode: row[1], type: row[2], oid: row[3], path: row[4] };
}

/**
 * Where to point, and as whom. Every value comes from the environment; nothing here is a deployment constant.
 *
 * ⛔ THE KEY IS READ AND NEVER PRINTED. From `APG_DASHBOARD_KEY`, or matched out of the file named by
 * `APG_DASHBOARD_ENV` — the value does not reach stdout, a log line or an error message.
 */
export function readProviderConfig(env = process.env, machine = machineFacts()) {
  let keyFromFile;
  if (env.APG_DASHBOARD_ENV) {
    const match = readFileSync(env.APG_DASHBOARD_ENV, 'utf8').match(/^\s*API_KEY\s*=\s*(.+?)\s*$/mu);
    keyFromFile = match?.[1];
  }
  return {
    baseUrl: env.APG_DASHBOARD_URL ?? 'http://localhost:9700',
    apiKey: env.APG_DASHBOARD_KEY ?? keyFromFile,
    // ⛔ DERIVED, NOT A FIXTURE NAME. This was 'host-a', so every run without the variable claimed and swept as a host
    // no real machine reports. aify-env names a machine `<platform>:<host>`, lowercased; the host key is the part after
    // the colon, so a manual run lands where the aify-env plugin does.
    hostKey: env.APG_DASHBOARD_HOST ?? deriveHostKey(machine),
    projectId: env.APG_DASHBOARD_PROJECT,
    // ⛔ DERIVED, NOT A CONSTANT. The service keeps one sweep cursor per (project, reporter), so two installs
    // sharing a name would share a cursor. The override stays: it is what the two-reporter experiment in
    // `docs/evidence/dashboard-seam-2026-09-30/` and the live proofs use.
    reporterId: env.APG_DASHBOARD_REPORTER ?? deriveReporterId(machine),
  };
}

/**
 * The host key aify-env would give this machine: its hostname, lowercased. PURE. A hostname that is not a plain DNS
 * label throws, naming the override, rather than becoming a key no other component would produce.
 */
export function deriveHostKey({ hostname: host }) {
  const key = String(host ?? '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]*$/u.test(key)) {
    throw new Error(`cannot derive a host key from hostname ${JSON.stringify(host)}; set APG_DASHBOARD_HOST instead`);
  }
  return key;
}

/** The service's limit on a reporter id (aify-dashboard DESIGN-QUIET-ANCHORS, Step 3, at 92bb8c7). */
export const REPORTER_ID_MAX = 128;

/**
 * A reporter name that tells installs apart: `apg@<hostname>/<platform>/<8 hex of the install path>`.
 *
 * PURE. The path is hashed so no path reaches a card. On Windows it is normalised first (slashes, case, a
 * trailing separator), because one directory arrives spelled several ways and a restarted provider must
 * continue the same cursor. Elsewhere case is significant, so it is left alone.
 *
 * ⛔ A name the service would refuse throws here instead of being truncated: a truncated name could collide
 * with another install's, which is the defect this function exists to prevent.
 */
export function deriveReporterId({ hostname: host, platform, isWsl, installPath }) {
  const kind = isWsl ? 'wsl' : platform;
  const path = platform === 'win32'
    ? String(installPath).replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase()
    : String(installPath).replace(/\/+$/u, '');
  const id = `apg@${host}/${kind}/${createHash('sha256').update(path).digest('hex').slice(0, 8)}`;
  const printable = /^[\x21-\x7e]+$/u.test(String(host ?? ''));
  if (!printable || id.length > REPORTER_ID_MAX) {
    throw new Error(`cannot derive a reporter id the dashboard accepts from hostname ${JSON.stringify(host)} `
      + `(at most ${REPORTER_ID_MAX} printable characters); set APG_DASHBOARD_REPORTER instead`);
  }
  return id;
}

/** The facts `deriveReporterId` needs, read from this machine. WSL reports `linux`, so it is told apart here. */
export function machineFacts() {
  let isWsl = false;
  if (process.platform === 'linux') {
    try { isWsl = /microsoft/iu.test(readFileSync('/proc/version', 'utf8')); } catch { isWsl = false; }
  }
  return {
    hostname: hostname(),
    platform: process.platform,
    isWsl,
    // The APG clone this module runs from: two levels up from scripts/lib/.
    installPath: resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'),
  };
}

/** The commit a run describes. ⛔ The COMMIT, because the tree can move under a long run. */
export function headOf(repoRoot) {
  return execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}
