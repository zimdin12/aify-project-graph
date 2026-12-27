// clangd keeps its index on disk and uses a part of it again while the source file is unchanged. It does not notice
// that the setup changed: an index built without the Microsoft headers misses every call through a std::unique_ptr,
// and with the headers back it still answered 1 use of 10, ready. So the index carries the setup it was built with,
// and one built with another setup, or an unknown one, is thrown away before clangd starts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** What decides how clangd reads a file, apart from the file: the program, the include paths and the compile flags. */
export function indexSetup({ command, include, flagsHash }) {
  let program = command;
  try { const { size, mtimeMs } = fs.statSync(command); program = `${command}|${size}|${Math.round(mtimeMs)}`; } catch { /* found by name on PATH */ }
  return crypto.createHash('sha256').update(JSON.stringify([program, include ?? null, flagsHash ?? null])).digest('hex');
}

/**
 * Make sure the index beside this compile database was built with `setup`. Returns whether an old one was thrown away.
 * Throws when it cannot be: an answer from it would look complete.
 */
export function keepIndexOfSetup({ databaseDir, setup }) {
  const home = path.join(databaseDir, '.cache', 'clangd');
  const index = path.join(home, 'index');
  const stamp = path.join(home, 'index-setup.txt');
  let built = null;
  try { built = fs.readFileSync(stamp, 'utf8'); } catch { /* an index from before the stamp, or none */ }
  if (built === setup) return false;
  const old = fs.existsSync(index);
  try {
    if (old) {
      // Renamed first, so a start that is cut off leaves no half of the old index behind.
      const aside = path.join(home, `index-old-${process.pid}-${Date.now()}`);
      fs.renameSync(index, aside);
      fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
    }
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(stamp, setup);
  } catch (error) {
    throw new Error(`the stored C++ index was built with another setup and could not be replaced (${error.code ?? error.message}): ${index}`);
  }
  return old;
}

/** One hash for the flags of all entries, without the file each one is for, so that a new source file keeps the index. */
export function hashOfFlags(entries) {
  const flags = new Set(entries.map(({ file = '', command, arguments: list }) => {
    const names = [file, file.replaceAll('/', '\\'), file.replaceAll('\\', '/'), file.replaceAll('/', '\\\\')].filter(Boolean);
    const text = names.reduce((left, name) => left.replaceAll(name, ''), list ? list.join(' ') : command ?? '');
    return text.replace(/(^|\s)(?:[-/]F[odp]:?\s*|-o\s+)(?:"[^"]*"|\S+)/gu, ' ').replace(/\s+/gu, ' ').trim();
  }));
  return crypto.createHash('sha256').update([...flags].sort().join('\n')).digest('hex').slice(0, 16);
}
