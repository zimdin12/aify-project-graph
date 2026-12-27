// The source files of a project as they are on disk, by size and time, and which are different since an earlier look.
//
// clangd and pyright learn of an edit only when somebody tells them. Without that an agent that asks right after an edit
// gets the old lines, misses the new call, and reads that the answer is ready. The TypeScript server watches for itself.
//
// No git here: starting a process takes up to a second on a busy PC, and this runs for every question. A thousand files
// take about 50 ms. Not looked at: files in ignored folders, and files outside the project.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { languageOfExtension, LSP_LANGUAGE_BY_EXTENSION } from '../language-registry.js';
import { isIgnoredDirName } from '../ingest/ignored-dirs.js';

/** Folders that hold no source of a project, not even generated or downloaded. */
const NEVER = new Set(['.git', '.aify-graph', 'node_modules']);

const isOf = (file, language) => (language === 'cpp' ? isCpp(file) : LSP_LANGUAGE_BY_EXTENSION[path.extname(file).toLowerCase()] === language);

/** Whether a file is C++ by its ending. Others can be included too. */
export const isCpp = (file) => ['cpp', 'c'].includes(languageOfExtension(path.extname(file)));

/** The files the server for `language` reads, and those with one of the `named` names (in small letters): absolute path to size and time. */
export const sourceFiles = (projectRoot, language, named = new Set()) => statesOf(filesBelow(projectRoot, isIgnoredDirName)
  .filter((file) => isOf(file, language) || named.has(path.basename(file).toLowerCase())));

/** All files of a project, and of the ignored folders in it that `wanted` takes, by their path in it (in small letters, with slashes). */
export function allFiles(projectRoot, wanted) {
  const place = (dir) => path.relative(projectRoot, dir).replaceAll('\\', '/').toLowerCase();
  const open = filesBelow(projectRoot, isIgnoredDirName);
  const ignored = foldersBelow(projectRoot).filter((dir) => !NEVER.has(path.basename(dir)) && wanted(place(dir)));
  return [...open, ...ignored.flatMap((dir) => filesBelow(dir, (name) => NEVER.has(name)))];
}

/** The ignored folders that are in no other ignored one. */
const foldersBelow = (dir) => entriesOf(dir).filter((entry) => entry.isDirectory())
  .flatMap(({ name }) => (isIgnoredDirName(name) ? [path.join(dir, name)] : foldersBelow(path.join(dir, name))));

export const statesOf = (files) => new Map(files.map((file) => [file, stateOf(file)]));

function filesBelow(dir, skips) {
  return entriesOf(dir).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? (skips(entry.name) ? [] : filesBelow(full, skips)) : [full];
  });
}

/** One value for the files, or for their names alone, in whatever order they were found. */
export const fingerprint = (files) => crypto.createHash('sha256').update(JSON.stringify([...files].sort())).digest('hex').slice(0, 16);

/** The files that are in both looks and were edited in between. */
export const editedBetween = (before, after) => [...after].filter(([file, state]) => before.has(file) && before.get(file) !== state).map(([file]) => file);

/** The files that are new, edited or gone. */
export const changedBetween = (before, after) => [...new Set([...before.keys(), ...after.keys()])].filter((file) => before.get(file) !== after.get(file));

/** A folder or file can go while we look; then it is not there. */
function entriesOf(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}
/** Size and time of a file, or null when it is not there. */
export function stateOf(file) {
  try { const { mtimeMs, size } = fs.statSync(file); return `${mtimeMs}:${size}`; } catch { return null; }
}
