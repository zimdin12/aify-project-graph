// clangd keeps its index beside the compile database it is started with, and uses a part of it again while the source
// file is unchanged. It does not notice that the setup changed: an index built without the Microsoft headers misses
// every call through a std::unique_ptr, and with the headers back it still answered 1 use of 10, ready.
//
// So each setup has its own folder, with its own copy of the database and its own index. Two sessions with different
// setups, one of an older version included, never write into the same index, whenever they start and however long they
// live. A setup is the clangd program, the variables and trusted compilers that decide which headers it finds, and the
// command of every file. A file that is new in the database does not make a new setup, or each one would cost a rebuild.
//
// Choosing a folder and writing its list of commands happen under one lock, so two sessions cannot both add a file with
// different commands. Folders are not removed: nothing here can tell whether another session still uses one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const DATABASE = 'compile_commands.json';
const COMMANDS = 'commands.json';
const PREFIX = 'clangd-';
/** A start holds the lock for some file reads and writes. One that waits longer than this fails and says so. */
const LOCK_WAIT_MS = 20_000;
/** What a compiler reads from the environment to find headers (paths), and extra options (as they are). */
const PATH_VARIABLES = ['INCLUDE', 'EXTERNAL_INCLUDE', 'CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH'];
const OPTION_VARIABLES = ['CL', '_CL_'];

const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** The folder to start clangd with for this database (its text): one built with the same setup, or a new one. */
export function databaseDirOfSetup({ codeIntelDir, database, command, queryDriver = null, env = process.env }) {
  const commands = commandsByFile(database);
  const environment = hash([programOf(command, env), queryDriver, PATH_VARIABLES.map((name) => pathList(env[name])), OPTION_VARIABLES.map((name) => env[name] ?? '')]);
  return underLock(codeIntelDir, () => {
    const known = setupDirs(codeIntelDir).filter((dir) => path.basename(dir).startsWith(`${PREFIX}${environment}-`));
    const dir = known.find((candidate) => agrees(commands, builtWith(candidate))) ?? path.join(codeIntelDir, `${PREFIX}${environment}-${hash([...commands])}`);
    fs.mkdirSync(dir, { recursive: true });
    // Files that left the database stay in the list: parts of the index still come from their old commands.
    writeIfOther(path.join(dir, COMMANDS), JSON.stringify([...new Map([...builtWith(dir) ?? [], ...commands])]));
    writeIfOther(path.join(dir, DATABASE), database);
    return dir;
  });
}

/** The lock is the operating system's, through an empty SQLite file. It ends with its holder and never by time: a holder that
 *  stalls could still write afterwards. */
function underLock(codeIntelDir, work) {
  const lock = new Database(path.join(codeIntelDir, 'clangd-setups.lock'), { timeout: LOCK_WAIT_MS });
  try {
    try { lock.exec('BEGIN EXCLUSIVE'); } catch (error) { throw new Error(`the folder of the C++ index could not be locked (${error.code}): ${codeIntelDir}`); }
    return work();
  } finally { lock.close(); }
}

const setupDirs = (codeIntelDir) => fs.readdirSync(codeIntelDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name.startsWith(PREFIX)).map((entry) => path.join(codeIntelDir, entry.name)).sort();

/** The program as it is on disk, so that an update of clangd is another setup. */
function programOf(command, env) {
  const places = path.isAbsolute(command) ? [command]
    : (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean).flatMap((dir) => [path.join(dir, command), path.join(dir, `${command}.exe`)]);
  for (const place of places) {
    try { const { size, mtimeMs } = fs.statSync(place); return [place, size, Math.round(mtimeMs)]; } catch { /* not here */ }
  }
  return [command];
}

/** The folders of a path list in their order, without the spellings that make no difference: "a;b;" and "a\;b". */
function pathList(value = '') {
  const same = process.platform === 'win32' ? (dir) => dir.replaceAll('\\', '/').toLowerCase() : (dir) => dir;
  return [...new Set(value.split(path.delimiter).map((dir) => same(dir.trim()).replace(/(?<=.)\/+$/u, '')).filter(Boolean))];
}

/** What each file is compiled with, where: relative include paths start at the directory. For a file that is there twice
 *  the order counts, because clangd takes the first. */
function commandsByFile(text) {
  const byFile = new Map();
  for (const { file, directory, command, arguments: list } of JSON.parse(text)) {
    byFile.set(file, [...(byFile.get(file) ?? []), hash([directory, command ?? null, list ?? null])]);
  }
  return byFile;
}

/** Every command a folder's index was ever built with, or null when that is unknown. */
function builtWith(dir) {
  try { return new Map(JSON.parse(fs.readFileSync(path.join(dir, COMMANDS), 'utf8'))); } catch { return null; }
}

/** Whether an index built with `built` holds for `commands`: each file that was ever indexed still has its command. */
const agrees = (commands, built) => built !== null
  && [...commands].every(([file, now]) => !built.has(file) || built.get(file).join() === now.join());

/** Another session may be reading the file, so it is replaced in one step. */
function writeIfOther(file, text) {
  let present = null;
  try { present = fs.readFileSync(file, 'utf8'); } catch { /* new */ }
  if (present === text) return;
  const next = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(next, text);
  fs.renameSync(next, file);
}
