// Skills APG used to ship and no longer does, and the rule for removing an installed copy.
//
// Not shipping a skill does not uninstall it: the copy stays in every runtime's skills folder and keeps loading. But
// those folders are shared with other products and with people's own edits, so a retired NAME is not proof of
// ownership. A copy is APG's only when its whole file set equals a version APG's git history shows under that
// runtime's tree. Any shipped version counts, because hosts carry older vintages than the last one.
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// The first five went on 2026-12-28 with APG's own tools for agents, the others on 2026-12-21.
export const RETIRED_SKILLS = Object.freeze([
  'aify-project-graph', 'blast-radius', 'cpp-inner-loop', 'find-the-doc', 'safe-to-delete',
  'graph-anchor-drift', 'graph-build-all', 'graph-build-briefs', 'graph-build-functionality',
  'graph-build-intelligence', 'graph-build-tasks', 'graph-dashboard', 'graph-feature-edit',
  'graph-guide', 'graph-pull-context', 'graph-task-edit', 'graph-walk-bugs',
]);

// The repo holds both CRLF and LF history, and a checkout may convert either way, so line endings are not a difference.
const normalise = (buffer) => buffer.toString('latin1').replaceAll('\r\n', '\n');

function git(repo, args) {
  // A hook or worktree caller exports GIT_DIR and friends, which would point this at another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const run = spawnSync('git', args, { cwd: repo, env, maxBuffer: 64 * 1024 * 1024 });
  if (run.error || run.status !== 0) throw new Error(`git ${args[0]} failed: ${run.error?.message ?? run.stderr.toString().trim()}`);
  return run.stdout;
}

/** Every distinct file set APG shipped for one skill in one runtime tree, each a Map of relative path to blob id. */
export function shippedVersions(repo, runtime, name) {
  const dir = name === 'aify-project-graph' ? `integrations/${runtime}/skill` : `integrations/${runtime}/skills/${name}`;
  const commits = git(repo, ['log', '--format=%H', '--', dir]).toString().split('\n').filter(Boolean);
  const versions = new Map();
  for (const commit of commits) {
    const entries = git(repo, ['ls-tree', '-r', '-z', commit, '--', dir]).toString().split('\0').filter(Boolean)
      .map((line) => { const [meta, path] = line.split('\t'); return [path.slice(dir.length + 1), meta.split(' ')[2]]; });
    if (entries.length) versions.set(JSON.stringify(entries), new Map(entries));
  }
  return [...versions.values()];
}

/**
 * The files under a directory, a Map of relative path to bytes; null when it holds anything but plain files and folders.
 * A Map, because an object loses a file named `__proto__`, and what is not seen here is deleted with the folder.
 */
function readTree(dir, prefix = '', files = new Map()) {
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!readTree(dir, rel, files)) return null;
    } else if (entry.isFile()) files.set(rel, readFileSync(join(dir, rel)));
    else return null;
  }
  return files;
}

/** The first of these paths that is a link (a junction on Windows), or undefined. Behind one lies a folder somebody else uses. */
const linkAmong = (paths) => paths.find((path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink());

const OURS = 'ours';
const NOT_OURS = 'not_ours';

/**
 * Is the copy of a retired skill in the skills folder `root` one APG shipped? null when nothing is installed under the
 * name. Anything that cannot be shown to be APG's, including a git failure, is not_ours and must be left alone.
 */
export function classifyRetired({ repo, runtime, root, name }) {
  const refuse = (detail) => ({ name, state: NOT_OURS, detail: `retired name, not ours, left: ${detail}` });
  try {
    const dir = join(root, name);
    if (!lstatSync(dir, { throwIfNoEntry: false })) return null;
    const link = linkAmong([dirname(root), root, dir]);
    if (link) return refuse(`${link} is a link`);
    const installed = readTree(dir);
    if (!installed) return refuse('it holds something other than plain files');
    const versions = shippedVersions(repo, runtime, name);
    if (versions.length === 0) return refuse('no shipped version is in this clone\'s git history (a shallow clone?)');

    const blob = new Map();
    const shippedText = (id) => {
      if (!blob.has(id)) blob.set(id, normalise(git(repo, ['cat-file', 'blob', id])));
      return blob.get(id);
    };
    const match = versions.some((version) => version.size === installed.size
      && [...version].every(([path, id]) => installed.has(path) && shippedText(id) === normalise(installed.get(path))));
    return match
      ? { name, state: OURS, detail: 'equals a version APG shipped' }
      : refuse(`it differs from all ${versions.length} versions APG shipped`);
  } catch (err) {
    return refuse(`could not be checked (${err.message})`);
  }
}

export const isOurs = (row) => row?.state === OURS;
