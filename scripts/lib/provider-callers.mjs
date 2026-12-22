// Answer the dashboard's `callers` call: who calls one function, as far as something checked it.
//
//   args    { symbol, file?, limit? } or { anchor, limit? }
//   answer  callers   calls the language server ties to this declaration, one entry per calling function, with a line
//           sameName  calls the index ties to it by its name alone, not checked
//           checkedBy whether the language server answered, and what stopped it
//
// The index alone is not enough: a call on an object it cannot type binds to any project function of that name. On
// one project it gave a function called `split` 360 callers in 301 files; the language server found 2 uses in 1.
// The language server alone is not enough either: it does not read files outside its project, so a real call can be
// in sameName. Neither list is dropped, and neither is presented as the other.
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { readIndexedCallers } from './provider-lookups.mjs';
import { readLive, LIVE_BOUNDS } from './provider-live.mjs';
import { guardRepositoryFile } from './provider-paths.mjs';
import { readAttestedSnapshot } from './provider-snapshot.mjs';
import { GraphView, nodeEntry } from './provider-subgraph.mjs';

const SAME_NAME_SHOWN = 5;
const TEXT_SHOWN = 160;
/**
 * How long one question may wait, in all, for a server that is reading the project; a ready server does not wait. One
 * worker answers every project's questions in turn, so the others wait as long.
 */
const READY_WAIT_MS = 15_000;
/**
 * How many files with a possible call are opened for the server. Without a tsconfig.json it knows only the files it has
 * opened, so it could never confirm a caller. Files that import the target come first.
 */
const FILES_OPENED = 30;
const SAME_NAME_NOTE = 'These lines call something of this name. Nothing checked that it is this one.';

export async function readCallers({ repoRoot, request, head, invoke }) {
  const indexed = readIndexedCallers({ repoRoot, request, head });
  if (!indexed.ok) return indexed;
  const { links, ...answer } = indexed.value;
  const linesOf = workingTreeLines(repoRoot);
  const asked = await askLanguageServer({ target: answer.target, opened: filesToOpen(answer.target, links, repoRoot), repoRoot, linesOf, invoke });
  const confirmed = mergeCallers(answer.callers.map((caller) => collectedCaller(caller, linesOf)), callersAt(asked.calls, { target: answer.target, repoRoot, head, linesOf }));
  // A link is settled when its line was answered as any use, or when its function is already named as a caller.
  const checked = new Set(asked.references.map(({ path, range }) => `${path}:${range?.start.line}`));
  const unchecked = links.filter(({ path, line, fromId }) => !checked.has(`${path}:${line}`) && !confirmed.some(({ from }) => from.id === fromId));
  return { ok: true, value: {
    ...answer,
    callers: confirmed.slice(0, request.limit),
    matched: confirmed.length,
    truncated: confirmed.length > request.limit,
    otherUses: asked.references.length - asked.calls.length,
    sameName: {
      matched: unchecked.length,
      files: new Set(unchecked.map(({ path }) => path)).size,
      links: unchecked.slice(0, SAME_NAME_SHOWN).map(({ path, line }) => ({ path, line, text: textAt(linesOf, path, line) })),
      note: SAME_NAME_NOTE,
    },
    checkedBy: { languageServer: asked.answered, problem: asked.problem },
  } };
}

/** What the language server says uses the target: every use, and those that are calls. `problem` says why it could not. */
async function askLanguageServer({ target, opened, repoRoot, linesOf, invoke }) {
  const without = (problem) => ({ references: [], calls: [], answered: false, problem });
  const position = positionOf(target, linesOf);
  if (!position) return without('the declaration is not at its indexed line in the working tree');
  const deadline = Date.now() + READY_WAIT_MS;
  const ask = () => readLive({ call: 'references', args: { file: target.path, ...position, limit: LIVE_BOUNDS.limit.max }, repoRoot, guardPath: guardRepositoryFile,
    invoke: (request) => invoke({ ...request, warmupFiles: opened, waitForReadyMs: Math.max(0, deadline - Date.now()) }) });
  let answer = await ask();
  // A server that has just started answers "nothing", or a part, before it has read the project. So ask once more.
  if (answer.ok && (answer.value.references.length === 0 || isLoading(answer.value))) answer = await ask();
  if (answer.reasonCode === 'language_unsupported') return without(`no language server reads ${extname(target.path)} files here`);
  if (!answer.ok) return without(answer.problem);
  const { references, evidence } = answer.value;
  const doubt = evidence.ready !== false ? null : isLoading(answer.value) ? 'the language server is still reading the project; ask again'
    : 'the language server does not say whether it read the whole project';
  if (references.length === 0 && doubt !== null) return without(`${doubt}. It found no use`);
  // What it named is real, whatever it has not read yet.
  return { references, calls: references.filter((reference) => isCall(reference, linesOf)), answered: true, problem: doubt && `${doubt}. Calls may be missing` };
}

/** Still at work, as opposed to a server that never says whether it is done, as TypeScript's does without a tsconfig.json. */
const isLoading = ({ evidence, freshness }) => evidence.ready === false && freshness !== 'unknown';

function filesToOpen(target, links, repoRoot) {
  const leads = [...links].sort((a, b) => Number(b.imports) - Number(a.imports)).map(({ path }) => path);
  return [...new Set([target.path, ...leads])].slice(0, FILES_OPENED).filter((file) => guardRepositoryFile({ repoRoot, file }).ok);
}

/** Where the target's name is written, 1-based, searched from its indexed line because decorators can come first. */
function positionOf({ name, path, lineRange }, linesOf) {
  const lines = linesOf(path);
  if (!lines || !lineRange) return null;
  const written = new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\w$])`, 'u');
  for (let line = lineRange[0]; line <= lineRange[1]; line += 1) {
    const found = written.exec(lines[line - 1] ?? '');
    if (found) return { line, col: found.index + 1 };
  }
  return null;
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
