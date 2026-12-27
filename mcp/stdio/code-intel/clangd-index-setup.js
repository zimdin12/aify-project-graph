// clangd keeps its index beside the compile database it is started with, and uses a part of it again while the source
// file is unchanged. It does not notice that the setup changed: an index built without the Microsoft headers misses
// every call through a std::unique_ptr, and with the headers back it still answered 1 use of 10, ready.
//
// So each setup has its own folder, with its own copy of the database and its own index. Two sessions with different
// setups, one of an older version included, never write into the same index, whenever they start and however long they
// live. A setup is the clangd program, the variables and trusted compilers that decide which headers it finds, and the
// command of every file. A file that is new in the database does not make a new setup, or each one would cost a rebuild.
//
// Choosing a folder, writing its list of commands and removing old folders happen under one lock, and every process
// that starts clangd in a folder is registered there. So two sessions cannot both add a file with different commands,
// and a folder goes only when none of its processes lives.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';

const DATABASE = 'compile_commands.json';
const COMMANDS = 'commands.json';
const USED = 'last-start.txt';
const PREFIX = 'clangd-';
const USERS = 'users';
const UNUSED_DAYS = 30;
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
    fs.writeFileSync(path.join(dir, USED), new Date().toISOString());
    fs.mkdirSync(path.join(dir, USERS), { recursive: true });
    fs.writeFileSync(path.join(dir, USERS, `${HERE}${process.pid}`), '');
    removeUnused(codeIntelDir);
    return dir;
  });
}

function underLock(codeIntelDir, work) {
  const until = Date.now() + LOCK_WAIT_MS;
  let release;
  while (release === undefined) {
    try { release = lockfile.lockSync(codeIntelDir, { lockfilePath: path.join(codeIntelDir, 'clangd-setups.lock'), realpath: false, stale: LOCK_WAIT_MS / 2 }); } catch (error) {
      if (error.code !== 'ELOCKED' || Date.now() > until) throw new Error(`the folder of the C++ index could not be locked (${error.code ?? error.message}): ${codeIntelDir}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try { return work(); } finally { release(); }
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

/** Process numbers mean something only on the machine, and in the system, that gave them. */
const HERE = `${process.platform}-${os.hostname()}-`;

/** Whether a process may still use the folder. The registrations of processes that are gone are removed. */
function isUsed(dir) {
  const users = fs.readdirSync(path.join(dir, USERS));
  const gone = users.filter((user) => user.startsWith(HERE) && !lives(Number(user.slice(HERE.length))));
  for (const user of gone) fs.rmSync(path.join(dir, USERS, user), { force: true });
  return gone.length < users.length;
}

function lives(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

/** Setups nobody started for long and whose processes are gone. Whatever is unknown counts as used. */
function removeUnused(codeIntelDir) {
  const before = Date.now() - UNUSED_DAYS * 86_400_000;
  for (const dir of setupDirs(codeIntelDir)) {
    try { if (!isUsed(dir) && fs.statSync(path.join(dir, USED)).mtimeMs < before) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the next start tries again */ }
  }
}
