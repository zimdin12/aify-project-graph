// Which C++ files can mean something else after some files changed.
//
// A header can switch code on or off, or change what a name stands for, in every file that is compiled with it: the files that
// include it, directly or through others, and what those include after it. Two sources say who includes what, because each
// misses something: the text has the includes of every branch and of files that are new, and clangd's own record has the
// ones a compiler took, however they were written. Where neither can tell, the answer is that nothing is known, and the
// caller builds the index again.
//
// Files are matched by name alone, without folders, so the answer can hold too many files: which of two "config.h" a
// compiler takes depends on flags this does not follow.
import fs from 'node:fs';

/** The name a file is matched by. */
export const includeName = (file) => file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1).toLowerCase();
const nameOfAddress = (address) => includeName(decodeURIComponent(address));

/** Every line that can take part in an include. No rule for how one is written: a line too many costs time, one too few an old answer. */
const LINE = /^.*(?:\b|_)(?:include|include_next|import|define)\b.*$/gmu;
/** A directive that includes something else than a written name. */
const COMPUTED = /^(?:.*\*\/)?[\s\uFEFF]*(?:#|%:)\s*include(?:_next)?\b\s*([A-Za-z_][^"<]*)$/u;
const NAME = /"([^"\r\n]+)"|<([^<>\r\n]+)>|([^\s"'<>()/\\,;:*?|=]+\.[\w+]+)/gu;

/**
 * What a file says about includes: `names`, the files it names, in their order, `lead`, the text that the files it includes
 * are compiled after, `computed`, the macros that stand where a file name should, and `folders`, the paths before the names.
 */
export function readIncludes(file) {
  const text = textOf(file);
  const lines = [...text.matchAll(LINE)];
  const last = lines.filter(([line]) => !/\bdefine\b/u.test(line)).at(-1);
  const written = lines.flatMap(([line]) => [...line.matchAll(NAME)].map(([, quoted, angled, bare]) => quoted ?? angled ?? bare));
  return {
    names: [...new Set(written.map(includeName))],
    lead: last ? text.slice(0, last.index + last[0].length) : '',
    computed: lines.flatMap(([line]) => COMPUTED.exec(line.replace(/\/\*.*?\*\//gu, ' '))?.[1] ?? []),
    folders: [...new Set(written.filter((name) => /[/\\]/u.test(name)))],
  };
}

/**
 * The names of all files whose meaning can depend on one of `changed`, or null when that is unknown.
 *   led       the changed ones whose lead is different, or that are gone
 *   files     what each file of the project says (path to its names and computed ones)
 *   texts     gives the texts in which a macro can be defined
 *   past      pairs of a file and the names it had before
 *   recorded  pairs of addresses from clangd's record: a file, and the ones it includes
 *   compiled  the files that have a command, or had one: a file that none of them leads to does not count, such as the
 *             unity file of a build, which includes a hundred sources after each other
 *   options   every text that can make a compiler include a file that no source names
 */
export function reachOf(changed, { led, files, texts, past = [], recorded, compiled, options = [] }) {
  if (recorded === null) return null;
  const lists = includeLists({ files, texts, past, recorded, options });
  const targets = grouped(lists.flatMap(([name, list]) => list.map((to) => [name, to])));
  const read = walk(compiled.map(includeName), targets);
  const used = lists.filter(([name]) => read.has(name));
  const holders = walk(changed.map(includeName), grouped(used.flatMap(([name, list]) => list.map((to) => [to, name]))));
  if (options.some((text) => [...holders].some((name) => text.toLowerCase().includes(name)))) return null;
  const after = used.filter(([name]) => holders.has(name)).flatMap(([, list]) => list.slice(list.findIndex((to) => holders.has(to)) + 1 || list.length));
  const own = led.map(includeName).flatMap((name) => [...targets.get(name) ?? []]);
  const known = new Set([...files.keys(), ...past.map(([file]) => file)].map(includeName));
  return new Set([...holders, ...[...walk([...after, ...own], targets)].filter((name) => known.has(name))]);
}

/** Lists of a name and the names it includes, in their order. What only the record has has no known place, so it comes first. */
function includeLists({ files, texts, past, recorded, options }) {
  const now = [...files].map(([file, says]) => [includeName(file), says]);
  const all = now.map(([name]) => name);
  const isUnknown = unknownMacros(texts, options);
  const taken = grouped(recorded.flatMap(([file, includes]) => includes.map((to) => [nameOfAddress(file), nameOfAddress(to)])));
  const known = new Set(all);
  const said = [...now.map(([name, { names, computed }]) => [name, computed.some(isUnknown) ? all : names]), ...past.map(([file, names]) => [includeName(file), names])]
    .map(([name, names]) => [name, [...[...taken.get(name) ?? []].filter((to) => !names.includes(to)), ...names]]);
  return [...said, ...[...taken].filter(([name]) => !known.has(name)).map(([name, names]) => [name, [...names]])];
}

/** Whether the file that a macro names cannot be read: it is put together, or an option or a definition says something else than a name. */
function unknownMacros(texts, options) {
  const answers = new Map();
  let read;
  return (operand) => {
    const [macro] = /^\w+/u.exec(operand);
    if (operand.slice(macro.length).trimStart().startsWith('(')) return true;
    if (!answers.has(macro)) {
      const definition = new RegExp(`\\bdefine\\s+${macro}\\b(?!\\s*["<])`, 'u');
      answers.set(macro, options.some((text) => text.includes(macro)) || (read ??= texts()).some((text) => definition.test(text)));
    }
    return answers.get(macro);
  };
}

function grouped(pairs) {
  const sets = new Map();
  for (const [from, to] of pairs) { if (!sets.has(from)) sets.set(from, new Set()); sets.get(from).add(to); }
  return sets;
}

function walk(start, edges) {
  const found = new Set(start);
  for (const name of found) for (const next of edges.get(name) ?? []) found.add(next);
  return found;
}

/** The text with its continued lines joined, or nothing for a file that is gone. */
export function textOf(file) {
  try { return fs.readFileSync(file, 'utf8').replace(/\\\r?\n/gu, ''); } catch { return ''; }
}
