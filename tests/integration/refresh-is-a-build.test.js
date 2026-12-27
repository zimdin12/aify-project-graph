// A refresh parses only what changed and must still give, row for row, the graph a forced build gives. The projects are
// random and few names are shared by many files, because a name that appears or goes changes links in files nobody touched.
import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensureFresh } from '../../mcp/stdio/freshness/orchestrator.js';
import { openDb } from '../../mcp/stdio/storage/db.js';

const EDITS = 14;
let base; let repo;
afterEach(() => { vi.restoreAllMocks(); try { rmSync(base, { recursive: true, force: true }); } catch { /* win lock */ } });

function randomFrom(seed) {
  let state = seed;
  return (count) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return Math.floor((state / 2 ** 32) * count); };
}

const NAMES = ['open', 'loadAll', 'shape', 'Store', 'render', 'parseIt'];
const STEMS = ['core', 'util', 'view', 'late'];
const DIRS = ['src', 'src/deep', 'lib'];
/** The text of one file: declarations, imports of files that may not exist, and calls of names declared anywhere. */
function textOf(path, next) {
  const pick = (list) => list[next(list.length)];
  const [one, two, three] = [pick(NAMES), pick(NAMES), pick(NAMES)];
  const stem = pick(STEMS);
  if (path.endsWith('.py')) return `from ${stem} import ${two}\n\nclass ${one}Base:\n    def ${three}(self):\n        return ${two}()\n\ndef ${one}():\n    return ${three}(1)\n`;
  if (path.endsWith('.php')) return `<?php\nnamespace App;\nclass ${one}Item extends ${two}Item { function ${three}() { return $this->${one}(); } }\n`;
  if (path.endsWith('.md')) return `# ${one}\n\nSee \`src/${stem}.js\` and [it](../lib/${stem}.py).\n`;
  return `import { ${two} } from './${stem}.js';\nimport main from '../lib/${stem}.js';\nexport class ${one}Box extends ${two}Box { ${three}() { return ${two}(main); } }\n`
    + `export ${next(2) ? 'default ' : ''}function ${one}() { return ${two}() + ${three}(${next(9)}); }\n`;
}

function rowsOf(dir) {
  const db = openDb(join(dir, '.aify-graph', 'graph.sqlite'));
  try {
    const sorted = (rows) => rows.map((row) => JSON.stringify(row)).sort();
    return {
      // A community's number is an arbitrary label for a group.
      nodes: sorted(db.all('SELECT * FROM nodes').map(({ extra, ...node }) => ({ ...node, extra: { ...JSON.parse(extra), community_id: undefined } }))),
      edges: sorted(db.all('SELECT * FROM edges')),
      unresolved: sorted(db.all('SELECT * FROM unresolved_refs').map((row) => ({ ...row, id: undefined }))),
      stored: db.all('SELECT file_path FROM file_extractions ORDER BY file_path').map((row) => row.file_path),
      searched: db.all('SELECT id, label FROM nodes_fts ORDER BY id').map((row) => `${row.id} ${row.label}`),
    };
  } finally { db.close(); }
}

it.each([1, 2, 3])('★★★ after every random edit a refresh equals a forced build (project %i)', async (seed) => {
  const next = randomFrom(seed);
  const pick = (list) => list[next(list.length)];
  const anyPath = () => `${pick(DIRS)}/${pick(STEMS)}.${pick(['js', 'js', 'ts', 'py', 'php', 'md'])}`;
  base = mkdtempSync(join(tmpdir(), 'apg-refresh-build-'));
  repo = join(base, 'live', 'repo'); mkdirSync(repo, { recursive: true });
  const judge = join(base, 'judge', 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
  const write = (path, text = textOf(path, next)) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
  git('init', '-q');
  write('.gitignore', '.aify-graph/\n');
  const paths = new Set(Array.from({ length: 14 }, anyPath));
  for (const path of paths) write(path);
  git('add', '-A'); git('commit', '-qm', 'start');
  await ensureFresh({ repoRoot: repo });

  // A graph just found fresh is trusted for 5 seconds, so each edit is 10 seconds after the one before.
  let later = 0; const now = Date.now; vi.spyOn(Date, 'now').mockImplementation(() => now() + later);
  let parsed = 0;
  for (let edit = 0; edit < EDITS; edit += 1) {
    const path = pick([...paths]); const other = anyPath();
    const kind = pick(['change', 'change', 'add', 'delete', 'move']);
    if (kind === 'change') write(path);
    if (kind === 'add') { write(other); paths.add(other); }
    if (kind === 'delete' && paths.size > 4) { rmSync(join(repo, path)); paths.delete(path); }
    if (kind === 'move' && !existsSync(join(repo, other))) {
      mkdirSync(dirname(join(repo, other)), { recursive: true }); renameSync(join(repo, path), join(repo, other)); paths.delete(path); paths.add(other);
    }
    const committed = next(3) > 0;
    later += 10_000;
    git('add', '-A'); if (committed) git('commit', '-qm', `${kind} ${path}`, '--allow-empty');
    const { processedFiles } = await ensureFresh({ repoRoot: repo });
    parsed += processedFiles.length;
    // The judge is a copy that never had a graph, so what an earlier refresh left behind stays visible.
    rmSync(judge, { recursive: true, force: true });
    cpSync(repo, judge, { recursive: true, filter: (from) => !from.endsWith('.aify-graph') });
    await ensureFresh({ repoRoot: judge, force: true });
    expect(rowsOf(repo), `edit ${edit}: ${kind} ${path} ${other}`).toEqual(rowsOf(judge));
  }
  expect(refreshedLessThanAll(parsed, paths.size), 'precondition: the refreshes did not parse everything').toBe(true);
}, 120_000);

const refreshedLessThanAll = (parsed, files) => parsed > 0 && parsed < EDITS * files / 2;
