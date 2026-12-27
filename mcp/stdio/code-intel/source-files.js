// The source files of a project as they are on disk, by size and time, and which are different since an earlier look.
//
// clangd and pyright learn of an edit only when somebody tells them. Without that an agent that asks right after an edit
// gets the old lines, misses the new call, and reads that the answer is ready. The TypeScript server watches for itself.
//
// No git here: starting a process takes up to a second on a busy PC, and this runs for every question. A thousand files
// take about 50 ms. Not looked at: files in ignored folders, such as headers a build generates (a start of clangd looks at
// those too), files outside the project, and C++ headers with an ending the language registry does not have.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cppExtensions, lspExtensions } from '../language-registry.js';
import { isIgnoredDirName } from '../ingest/ignored-dirs.js';

/** Extensions of what the server for `language` reads. For C++ that is also what is only ever included, such as .inl. */
const extensionsFor = (language) => new Set([...lspExtensions(language), ...(language === 'cpp' ? ['source', 'header', 'inline'].flatMap(cppExtensions) : [])]);

/** Folders that hold no source of a project, not even generated or downloaded. */
const NEVER = new Set(['.git', '.aify-graph', 'node_modules']);

/** All of them, also in the ignored folders: a build can have tens of thousands of files, so this is for a start only. */
export const allSourceFiles = (projectRoot, language) => sourceFiles(projectRoot, language, (name) => NEVER.has(name));

/** The files the server for `language` reads: absolute path to size and time. */
export function sourceFiles(projectRoot, language, skips = isIgnoredDirName) {
  const extensions = extensionsFor(language);
  const files = new Map();
  const look = (dir) => {
    for (const entry of entriesOf(dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!skips(entry.name)) look(full); }
      else if (extensions.has(path.extname(entry.name).toLowerCase())) files.set(full, stateOf(full));
    }
  };
  look(projectRoot);
  return files;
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
