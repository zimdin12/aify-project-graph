// The text of one commit: its paths, a file, and a search over its lines. Nothing here reads the working tree.
import { spawnSync } from 'node:child_process';

const OPTIONS = Object.freeze({ encoding: 'utf8', timeout: 20_000, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

/** Every function throws when git could not do what was asked, so "nothing found" always means that. */
export function openCommit(repoRoot, commit) {
  const git = (...args) => {
    const { status, stdout, stderr, error } = spawnSync('git', ['-C', repoRoot, ...args], OPTIONS);
    // Exit 1 is grep's "no line matched", but git also ends with 1 after "error: unable to read" one of the files.
    const failed = error ?? (/^(?:error|fatal):.*$/mu.exec(stderr)?.[0] || (status !== 0 && !(status === 1 && args[0] === 'grep')));
    if (failed) throw new Error(`git ${args[0]} failed: ${failed.message ?? failed}`);
    return stdout;
  };
  return {
    paths: () => new Set(git('ls-tree', '-r', '-z', '--name-only', commit).split('\0').filter(Boolean)),
    read: (path) => git('show', `${commit}:${path}`),
    /** The lines holding any of `literals`, in files matching `globs`: `[{ path, line, text, indented }]`, text trimmed. */
    grep: (literals, globs, ...flags) => {
      const out = git('grep', '-I', '-n', '-z', '-F', ...flags, ...literals.flatMap((literal) => ['-e', literal]), commit, '--', ...globs);
      // `commit:path NUL line NUL text LF`
      return [...out.matchAll(/([^\0\n]+)\0(\d+)\0([^\n]*)(?:\n|$)/gu)]
        .map(([, path, line, text]) => ({ path: path.slice(commit.length + 1), line: Number(line), text: text.trim(), indented: /^\s/u.test(text) }));
    },
  };
}
