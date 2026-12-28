// Answer the dashboard's `callers` call: who calls one function, as far as something checked it.
//
//   args    { symbol, file?, limit? } or { anchor, limit? }
//   answer  callers   calls the language server ties to this declaration, one entry per calling function, with a line
//           sameName  calls the index ties to it by its name alone, not checked: five of them beside checked callers, and as
//                     many as the limit allows where no server answered, because they are all there is to go on. Then the
//                     calls the commit holds and the index could not tie are among them (provider-text-calls.mjs)
//           checkedBy whether the language server answered, and what stopped it
//
// The index alone is not enough: a call on an object it cannot type binds to any project function of that name. On
// one project it gave a function called `split` 360 callers in 301 files; the language server found 2 uses in 1.
// The language server alone is not enough either: it does not read files outside its project, so a real call can be
// in sameName. Neither list is dropped, and neither is presented as the other.
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { inferLanguage } from '../../mcp/stdio/code-intel/backends.js';
import { readIndexedCallers } from './provider-lookups.mjs';
import { isLoading, readingDoubt, readLive, LIVE_BOUNDS, READY_WAIT_MS } from './provider-live.mjs';
import { guardRepositoryFile } from './provider-paths.mjs';
import { readAttestedSnapshot } from './provider-snapshot.mjs';
import { GraphView, nodeEntry } from './provider-subgraph.mjs';
import { callsInCommit, SAME_NAME_NOTE } from './provider-text-calls.mjs';

const SAME_NAME_SHOWN = 5;
const TEXT_SHOWN = 160;
/** How many files with a possible call are opened for the server in one question. */
const FILES_OPENED = 30;

export async function readCallers({ repoRoot, request, head, invoke }) {
  const indexed = readIndexedCallers({ repoRoot, request, head });
  if (!indexed.ok) return indexed;
  const { links, ...answer } = indexed.value;
  const linesOf = workingTreeLines(repoRoot);
  const asked = await askLanguageServer({ target: answer.target, links, repoRoot, linesOf, invoke });
  const confirmed = mergeCallers(answer.callers.map((caller) => collectedCaller(caller, linesOf)), callersAt(asked.calls, { target: answer.target, repoRoot, head, linesOf }));
  // Beside calls named by a server that read everything, the index's links are enough to show what it did not confirm. Otherwise,
  // and where it named none, every call counts. What an earlier collection confirmed says nothing about the others.
  const settled = asked.answered && !asked.problem && asked.calls.length > 0;
  const inCommit = settled ? { links: [], note: SAME_NAME_NOTE } : callsInCommit({ repoRoot, head, target: answer.target });
  const unchecked = unsettled([...links, ...inCommit.links], { confirmed, references: asked.references });
  return { ok: true, value: {
    ...answer,
    callers: confirmed.slice(0, request.limit),
    matched: confirmed.length,
    truncated: confirmed.length > request.limit,
    otherUses: asked.references.length - asked.calls.length,
    sameName: {
      matched: unchecked.length,
      files: new Set(unchecked.map(({ path }) => path)).size,
      links: unchecked.slice(0, asked.answered ? SAME_NAME_SHOWN : request.limit).map(({ path, line, anchor, text }) => ({ path, line, text: (text ?? textAt(linesOf, path, line)).slice(0, TEXT_SHOWN), anchor })),
      note: unchecked.length > 0 ? inCommit.note : inCommit.note.replace(SAME_NAME_NOTE, 'No other call of this name was found.'),
    },
    checkedBy: { languageServer: asked.answered, problem: asked.problem },
  } };
}

/** Each line once. One is settled when the server answered it as any use, or when its function is already named as a caller. */
function unsettled(links, { confirmed, references }) {
  const seen = new Set(references.map(({ path, range }) => `${path}:${range?.start.line}`));
  const named = new Set(confirmed.map(({ from }) => keyOf(from.anchor)));
  return links.filter(({ path, line, anchor }) => {
    const at = `${path}:${line}`;
    if (seen.has(at) || (anchor && named.has(keyOf(anchor)))) return false;
    seen.add(at);
    return true;
  });
}

const keyOf = (anchor) => anchor && JSON.stringify([anchor.path, anchor.name ?? null]);

/** What the language server says uses the target: every use, and those that are calls. `problem` says why it could not. */
async function askLanguageServer({ target, links, repoRoot, linesOf, invoke }) {
  const without = (problem) => ({ references: [], calls: [], answered: false, problem });
  const position = positionOf(target, linesOf);
  if (!position) return without('the declaration is not at its indexed line in the working tree');
  const deadline = Date.now() + READY_WAIT_MS;
  const ask = (files) => readLive({ call: 'references', args: { file: target.path, ...position, limit: LIVE_BOUNDS.limit.max }, repoRoot, guardPath: guardRepositoryFile,
    invoke: (request) => invoke({ ...request, warmupFiles: files, waitForReadyMs: Math.max(0, deadline - Date.now()) }) });
  let answer = await ask([target.path]);
  if (answer.ok) {
    const { references } = answer.value;
    const unread = filesWorthOpening({ target, links, references, repoRoot });
    // A server that has just started answers "nothing", or a part, before it has read the project. So ask once more.
    if (unread.length > 0 || references.length === 0 || isLoading(answer.value)) answer = await ask([target.path, ...unread]);
  }
  if (answer.reasonCode === 'language_unsupported') return without(`no language server reads ${extname(target.path)} files here`);
  if (!answer.ok) return without(answer.problem);
  const { references, matched } = answer.value;
  const cut = matched.references > references.length ? `only the first ${references.length} of ${matched.references} uses were looked at` : null;
  const doubt = [readingDoubt(answer.value), cut].filter(Boolean).join('; ') || null;
  if (references.length === 0 && doubt !== null) return without(`${doubt}. It found no use`);
  // What it named is real, whatever it has not read yet.
  return { references, calls: references.filter((reference) => isCall(reference, linesOf)), answered: true, problem: doubt && `${doubt}. Calls may be missing` };
}

/**
 * Files that import the target and hold a link, and in which the server named no use. A TypeScript server without a tsconfig.json knows
 * only the files it has opened, and with one it knows only that project's. clangd has an index of its own and builds a
 * syntax tree for every open file, so a C++ question opens nothing extra.
 */
function filesWorthOpening({ target, links, references, repoRoot }) {
  if (inferLanguage(target.path) !== 'typescript') return [];
  const read = new Set([target.path, ...references.map(({ path }) => path)]);
  const importing = new Set(links.filter(({ path, imports }) => imports && !read.has(path)).map(({ path }) => path));
  return [...importing].filter((file) => guardRepositoryFile({ repoRoot, file }).ok).slice(0, FILES_OPENED);
}

/**
 * Where the target's name is written, 1-based, searched from its indexed line because decorators can come first. In
 * `Gear<T>::Gear(int teeth)`, which can stand on two lines, the first one names the class, and a server asked there answers for
 * the class.
 */
function positionOf({ name, path, lineRange }, linesOf) {
  const lines = linesOf(path);
  if (!lines || !lineRange) return null;
  const text = lines.slice(lineRange[0] - 1, lineRange[1]).join('\n');
  const written = new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\w$]|\\s*(?:<[^()]*>\\s*)?::)`, 'u');
  const found = written.exec(text);
  if (!found) return null;
  const before = text.slice(0, found.index).split('\n');
  return { line: lineRange[0] + before.length - 1, col: before.at(-1).length + 1 };
}

const isCall = ({ path, range }, linesOf) => range !== null
  && /^\s*(?:\?\.)?(?:<[^()]*>)?\s*\(/u.test((linesOf(path)?.[range.end.line - 1] ?? '').slice(range.end.col - 1));

/** One entry per calling function, from the function the index holds around each call, or the file where none does. */
function callersAt(calls, { target, repoRoot, head, linesOf }) {
  if (calls.length === 0) return [];
  const around = readAttestedSnapshot({ repoRoot, head, capture: (db) => {
    const view = new GraphView(db, null);
    return { ok: true, value: { entries: calls.map(({ path, range }) => {
      const row = view.symbolAround(path, range.start.line) ?? view.fileNode(path);
      return row ? nodeEntry(view, row) : fileEntry(path);
    }) } };
  } });
  const entries = around.ok ? around.value.entries : calls.map(({ path }) => fileEntry(path));
  const byFunction = new Map();
  calls.forEach(({ path, range }, i) => {
    const { line } = range.start;
    const held = byFunction.get(entries[i].id);
    if (held) { held.calls += 1; return; }
    byFunction.set(entries[i].id, { from: entries[i], to: target, type: 'CALLS', provenance: 'LSP_VERIFIED', resolution: 'compiler', confidence: null, line, text: textAt(linesOf, path, line), calls: 1 });
  });
  return [...byFunction.values()];
}

/** A file the index does not hold, such as one added since. */
const fileEntry = (path) => ({ id: `file:${path}`, kind: 'File', name: path.split('/').pop(), qname: null, path, lineRange: null, anchor: { kind: 'file', path } });

/** A caller an earlier collection confirmed. The index keeps one line per function, so how often it calls is unknown. */
const collectedCaller = (caller, linesOf) => ({ ...caller, text: textAt(linesOf, caller.from.path, caller.line), calls: null });

/** Live answers first; an earlier collection's compiler links add only functions the live answer did not name. */
function mergeCallers(collected, live) {
  const named = new Set(live.map(({ from }) => from.id));
  return [...live, ...collected.filter(({ from }) => !named.has(from.id))];
}

const textAt = (linesOf, path, line) => (linesOf(path)?.[line - 1] ?? '').trim().slice(0, TEXT_SHOWN);

function workingTreeLines(repoRoot) {
  const files = new Map();
  return (path) => {
    if (!files.has(path)) {
      files.set(path, guardRepositoryFile({ repoRoot, file: path }).ok ? readFileSync(join(repoRoot, path), 'utf8').split(/\r?\n/u) : null);
    }
    return files.get(path);
  };
}
