// Which C++ files can mean something else after some files changed, by their #include lines.
//
// A header can switch code on or off, or change what a name stands for, in every file that is compiled with it: the files that
// include it, directly or through others, and what those include after it. Files are matched by name alone, without
// folders, so the answer can hold too many files and not too few: which of two "config.h" a compiler takes depends on flags
// this does not follow. A header from outside the project is left out, because it was not written for the project's names.
import fs from 'node:fs';

/** Space in a directive, which can hold comments. */
const GAP = String.raw`(?:[ \t]|/\*.*?\*/)*`;
/** An include, first on its line or after the end of a comment: "#include" in the middle of a comment is only a word. */
const INCLUDE = new RegExp(String.raw`^(?:.*\*/)?${GAP}#${GAP}(?:include|include_next|import)\b${GAP}(?:["<]([^">\r\n]+)[">]|([A-Za-z_]\w*.*))`
  + String.raw`|__has_include(?:_next)?\s*\(\s*["<]([^">\r\n]+)[">]`, 'gmu');

/** The name a file is matched by. */
export const includeName = (file) => file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1).toLowerCase();

/** The text of a file that the files it includes are compiled after: all up to its last include. */
export function leadOf(file) {
  const text = textOf(file);
  const last = [...text.matchAll(INCLUDE)].at(-1);
  return last ? text.slice(0, last.index + last[0].length) : '';
}

/**
 * The names of all files whose meaning can depend on one of `changed`. `led` are the changed ones with another lead. `files` are
 * the project's files, and `compiled` those that have a command: a file that none of them leads to does not count, such as
 * the unity file of a build, which includes a hundred sources after each other. `forced` are pairs of a source file and a
 * file that its command includes first; `defined` tells whether some command mentions a macro.
 */
export function reachOf(changed, { led = changed, files, compiled, forced = [], defined = () => false }) {
  const texts = new Map([...files, ...forced.map(([, header]) => header)].map((file) => [file, textOf(file)]));
  const every = includeLists(texts, forced, defined);
  const targets = grouped(every.flatMap(([name, list]) => list.map((to) => [name, to])));
  const read = walk(compiled.map(includeName), targets);
  const lists = every.filter(([name]) => read.has(name));
  const holders = walk(changed.map(includeName), grouped(lists.flatMap(([name, list]) => list.map((to) => [to, name]))));
  const after = lists.filter(([name]) => holders.has(name)).flatMap(([, list]) => list.slice(list.findIndex((to) => holders.has(to)) + 1 || list.length));
  const own = led.map(includeName).flatMap((name) => [...targets.get(name) ?? []]);
  const known = new Set([...texts.keys()].map(includeName));
  return new Set([...holders, ...[...walk([...after, ...own], targets)].filter((name) => known.has(name))]);
}

/** For each file its name and the names it includes, in their order. */
function includeLists(texts, forced, defined) {
  const all = [...texts.keys()].map(includeName);
  const lists = [...texts].map(([file, text]) => [includeName(file), [...text.matchAll(INCLUDE)].flatMap(([, name, macro, asked]) => (
    macro === undefined ? [includeName(name ?? asked)] : targetsOf(macro.trim(), [...texts.values()], defined) ?? all))]);
  const first = grouped(forced.map(([source, header]) => [includeName(source), includeName(header)]));
  return lists.map(([name, list]) => [name, [...first.get(name) ?? [], ...list]]);
}

/** The files `#include MACRO` can name: none when nothing defines it, null when it is not a plain file name everywhere. */
function targetsOf(macro, texts, defined) {
  const [name] = /^\w+/u.exec(macro);
  if (macro.slice(name.length).trimStart().startsWith('(') || defined(name)) return null;
  const definition = new RegExp(`#\\s*define\\s+${name}\\b[ \\t]*([^\\r\\n]*)`, 'gu');
  const values = texts.flatMap((text) => [...text.matchAll(definition)].map(([, value]) => /^["<]([^">]+)[">]/u.exec(value)?.[1]));
  return values.includes(undefined) ? null : values.map(includeName);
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
function textOf(file) {
  try { return fs.readFileSync(file, 'utf8').replace(/\\\r?\n/gu, ''); } catch { return ''; }
}
