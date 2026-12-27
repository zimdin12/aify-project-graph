// The source files of a project as they are on disk, by size and time, and which are different since an earlier look.
//
// clangd and pyright learn of an edit only when somebody tells them. Without that an agent that asks right after an edit
// gets the old lines, misses the new call, and reads that the answer is ready. The TypeScript server watches for itself.
//
// No git here: starting a process takes up to a second on a busy PC, and this runs for every question. A thousand files
// take about 50 ms. What clangd reads besides is in index-inputs.js.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cppExtensions, lspExtensions } from '../language-registry.js';
import { isIgnoredDirName } from '../ingest/ignored-dirs.js';

/** All files of a project, without its ignored folders. */
export function filesOf(dir) {
  return entriesOf(dir).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? (isIgnoredDirName(entry.name) ? [] : filesOf(full)) : [full];
  });
}

const endsWith = (extensions) => (file) => extensions.includes(path.extname(file).toLowerCase());
const HEADERS = ['header', 'inline'].flatMap(cppExtensions);
export const isHeader = endsWith(HEADERS);

/** The files the server for `language` reads: absolute path to size and time. For C++ also what is only ever included, such as .inl. */
export function sourceFiles(projectRoot, language) {
  const isOf = endsWith([...lspExtensions(language), ...(language === 'cpp' ? HEADERS : [])]);
  return new Map(filesOf(projectRoot).filter(isOf).map((file) => [file, stateOf(file)]));
}

/** One value for the files, or for their names alone, in whatever order they were found. */
export const fingerprint = (files) => crypto.createHash('sha256').update(JSON.stringify([...files].sort())).digest('hex').slice(0, 16);

/** The files that are in both looks and were edited in between. */
export const editedBetween = (before, after) => [...after].filter(([file, state]) => before.has(file) && before.get(file) !== state).map(([file]) => file);

/** A folder or file can go while we look; then it is not there. */
function entriesOf(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}
/** Size and time of a file, or null when it is not there. */
export function stateOf(file) {
  try { const { mtimeMs, size } = fs.statSync(file); return `${mtimeMs}:${size}`; } catch { return null; }
}
