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
  const blobs = (names) => {
    const { status, stdout, stderr, error } = spawnSync('git', ['-C', repoRoot, 'cat-file', '--batch'], { ...OPTIONS, encoding: 'buffer', stdio: 'pipe', input: Buffer.from(`${names.join('\n')}\n`) });
    if (error || status !== 0) throw new Error(`git cat-file failed: ${error?.message ?? stderr}`);
    let at = 0;
    return names.map((name) => {
      // `oid blob size LF`, the bytes, LF
      const head = stdout.toString('utf8', at, stdout.indexOf(10, at));
      const size = Number(/ blob (\d+)$/u.exec(head)?.[1] ?? NaN);
      if (Number.isNaN(size)) throw new Error(`git cat-file failed: ${name}: ${head}`);
      const start = at + Buffer.byteLength(head) + 1;
      at = start + size + 1;
      return stdout.toString('utf8', start, start + size);
    });
  };
  return {
    paths: () => new Set(git('ls-tree', '-r', '-z', '--name-only', commit).split('\0').filter(Boolean)),
    /** Every regular file with the id of its text: no link, whose text is another path, and no submodule. A Map. */
    regularFiles: () => new Map(git('ls-tree', '-r', '-z', commit).split('\0').filter((entry) => /^100\d+ blob /u.test(entry))
      .map((entry) => [entry.slice(entry.indexOf('\t') + 1), /^\d+ blob ([0-9a-f]+)/u.exec(entry)[1]])),
    /** The branch the checkout is on now, or null when it is on none. */
    branch: () => { const name = git('rev-parse', '--abbrev-ref', 'HEAD').trim(); return name === 'HEAD' ? null : name; },
    read: (path) => git('show', `${commit}:${path}`),
    /** The text of many files, read by one git: a Map from path to text. */
    readAll: (paths) => new Map(paths.length === 0 ? [] : blobs(paths.map((path) => `${commit}:${path}`)).map((text, i) => [paths[i], text])),
    /** The same for `[path, id]` pairs of `regularFiles`. */
    readFiles: (files) => new Map(files.length === 0 ? [] : blobs(files.map(([, id]) => id)).map((text, i) => [files[i][0], text])),
    /** The lines holding any of `literals`, in files matching `globs`: `[{ path, line, text, indented }]`, text trimmed. */
    grep: (literals, globs, ...flags) => {
      const out = git('grep', '-I', '-n', '-z', '-F', ...flags, ...literals.flatMap((literal) => ['-e', literal]), commit, '--', ...globs);
      // `commit:path NUL line NUL text LF`
      return [...out.matchAll(/([^\0\n]+)\0(\d+)\0([^\n]*)(?:\n|$)/gu)]
        .map(([, path, line, text]) => ({ path: path.slice(commit.length + 1), line: Number(line), text: text.trim(), indented: /^\s/u.test(text) }));
    },
  };
}
