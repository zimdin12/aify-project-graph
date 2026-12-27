// The source files of a project as they are on disk, by size and time, and which were edited since an earlier look.
//
// clangd and pyright learn of an edit only when somebody tells them. Without that an agent that asks right after an edit
// gets the old lines, misses the new call, and reads that the answer is ready. The TypeScript server watches for itself.
//
// No git here: starting a process takes up to a second on a busy PC, and this runs for every question. A thousand files
// take about 50 ms. Files in ignored folders, such as headers a build generates, are not looked at.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LSP_LANGUAGE_BY_EXTENSION } from '../language-registry.js';
import { isIgnoredDirName } from '../ingest/ignored-dirs.js';

/** The files the server for `language` reads: absolute path to size and time. */
export function sourceFiles(projectRoot, language) {
  const files = new Map();
  const look = (dir) => {
    for (const entry of entriesOf(dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!isIgnoredDirName(entry.name)) look(full); }
      else if (LSP_LANGUAGE_BY_EXTENSION[path.extname(entry.name).toLowerCase()] === language) files.set(full, stateOf(full));
    }
  };
  look(projectRoot);
  return files;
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
