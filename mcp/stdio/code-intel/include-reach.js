// Which C++ files can mean something else after some files changed, by the names in their #include lines.
//
// A header can switch code on or off in every file that is compiled with it: the files that include it, directly or through
// others, and what those include after it. Files are matched by name alone, without folders, so the answer can hold too
// many files and not too few: which of two "config.h" a compiler takes depends on flags this does not follow.
import fs from 'node:fs';
import path from 'node:path';

const INCLUDE = /#\s*(?:include|include_next|import)\b\s*(?:["<]([^">\r\n]+)[">]|([A-Za-z_]\w*[^\r\n]*))|__has_include(?:_next)?\s*\(\s*["<]([^">\r\n]+)[">]/gu;

/** The name a file is matched by. */
export const includeName = (file) => file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1).toLowerCase();

/**
 * The names of all files whose meaning can depend on one of `changed`. `files` are the project's files; `forced` are pairs of
 * a source file and a file its command includes first; `defined` tells whether some command mentions a macro.
 */
export function reachOf(changed, { files, forced = [], defined = () => false }) {
  const texts = new Map([...files, ...forced.map(([, header]) => header)].map((file) => [file, textOf(file)]));
  const includes = new Map();
  const add = (from, to) => { if (!includes.has(from)) includes.set(from, new Set()); includes.get(from).add(to); };
  const macros = new Map();
  for (const [file, text] of texts) {
    for (const [, name, macro, asked] of text.matchAll(INCLUDE)) {
      if (macro === undefined) add(includeName(file), includeName(name ?? asked));
      else macros.set(file, [...macros.get(file) ?? [], macro.trim()]);
    }
  }
  for (const [source, header] of forced) add(includeName(source), includeName(header));
  const all = [...texts.keys()].map(includeName);
  for (const [file, names] of macros) {
    for (const macro of names) for (const target of targetsOf(macro, texts.values(), defined) ?? all) add(includeName(file), target);
  }
  return walk(walk(new Set(changed.map(includeName)), reversed(includes)), includes);
}

/** The files `#include MACRO` can name: none when nothing defines it, null when it is not a plain file name everywhere. */
function targetsOf(macro, texts, defined) {
  const [name] = /^\w+/u.exec(macro);
  if (macro.slice(name.length).trimStart().startsWith('(') || defined(name)) return null;
  const definition = new RegExp(`#\\s*define\\s+${name}\\b[ \\t]*([^\\r\\n]*)`, 'gu');
  const values = [...texts].flatMap((text) => [...text.matchAll(definition)].map(([, value]) => /^["<]([^">]+)[">]/u.exec(value)?.[1]));
  return values.includes(undefined) ? null : values.map(includeName);
}

function reversed(edges) {
  const back = new Map();
  for (const [from, targets] of edges) for (const to of targets) { if (!back.has(to)) back.set(to, []); back.get(to).push(from); }
  return back;
}

function walk(start, edges) {
  const found = new Set(start);
  for (const name of found) for (const next of edges.get(name) ?? []) found.add(next);
  return found;
}

/** The text with its continued lines joined, or nothing for a file that is gone. */
function textOf(file) {
  try { return fs.readFileSync(path.resolve(file), 'utf8').replace(/\\\r?\n/gu, ''); } catch { return ''; }
}
