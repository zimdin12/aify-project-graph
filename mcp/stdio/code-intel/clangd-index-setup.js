// clangd keeps its index beside the compile database it is started with, and uses a part of it again while the source
// file of that part is unchanged. It does not notice that something else changed: an index built without the Microsoft
// headers misses every call through a std::unique_ptr, and with the headers back it still answered 1 use of 10, ready. And
// after an edit of a header that switches code on, the files that include it kept their old calls, ready.
//
// So a session has a folder to itself while it runs, with its own copy of the database and its own index. It takes one that
// was built with the same setup, and removes the parts that the changes since then can reach. A setup is what clangd is
// started with (the program, the variables and trusted compilers that decide which headers it finds, the user's config) and
// what each source file is compiled with (its commands, the response files in them, the .clangd files above it). A file that
// is new in the database does not make a new setup, or each one would cost a rebuild.
//
// While another session uses the folder, a new one gets a copy: a clangd that is still building writes what it read before
// the change. Folders are not removed; there are as many as setups and sessions at the same time.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { allFiles, changedBetween, sourceFiles, stateOf } from './source-files.js';
import { includeName, readIncludes, reachOf, textOf as joinedText } from './include-reach.js';
import { fileOfPart, PARTS, partsOf, recordedIncludes } from './index-parts.js';

const DATABASE = 'compile_commands.json';
const COMMANDS = 'commands.json';
const FILES = 'files.json';
const PROCESS = 'process';
const IN_USE = 'in-use.lock';
const PREFIX = 'clangd-';
/** Changes with what a folder must hold. Older versions share a folder between sessions and do not know what changed. */
const LAYOUT = 2;
/** A start holds the lock for some file reads and writes. One that waits longer than this fails and says so. */
const LOCK_WAIT_MS = 20_000;
/** What a compiler reads from the environment to find headers (paths), and extra options (as they are). */
const PATH_VARIABLES = ['INCLUDE', 'EXTERNAL_INCLUDE', 'CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH'];
const OPTION_VARIABLES = ['CL', '_CL_'];

const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** What decides whether a stored index holds: `environment` for every file, and for each source file its commands. */
export function setupOf({ database, command, queryDriver = null, env = process.env }) {
  const environment = hash([LAYOUT, programOf(command, env), queryDriver, PATH_VARIABLES.map((name) => pathList(env[name])), OPTION_VARIABLES.map((name) => env[name] ?? ''), textOf(userConfig(env))]);
  return { environment, commands: commandsByFile(database) };
}

/**
 * Take a folder to start clangd with for this database (its text) and the files of the project as they are now. `states` are
 * those of the files that count, and `named` the names in their includes. `servedBy` takes the id of the process that writes
 * into the folder, and `release` gives it back when that has ended.
 */
export function claimFolder({ projectRoot, codeIntelDir, database, ...start }) {
  const { environment, commands } = setupOf({ database, ...start });
  return underLock(codeIntelDir, () => {
    const known = setupDirs(codeIntelDir).filter((dir) => path.basename(dir).startsWith(`${PREFIX}${environment}-`) && agrees(commands, builtWith(dir))).sort(latestFirst);
    const { dir, lock } = firstFree(known) ?? newFolder(codeIntelDir, environment, known[0]);
    let looked;
    try { looked = bringUpToDate(dir, { projectRoot, database, commands, env: start.env ?? process.env }); } catch (error) { lock.close(); throw error; }
    return {
      dir,
      ...looked,
      servedBy: (pid) => fs.writeFileSync(path.join(dir, PROCESS), String(pid)),
      release: () => { if (lock.open) { fs.rmSync(path.join(dir, PROCESS), { force: true }); lock.close(); } },
    };
  });
}

/** Make the index in a folder one that holds for these files, and write down what it is built with. */
function bringUpToDate(dir, { projectRoot, database, commands, env }) {
  const before = mapIn(path.join(dir, FILES));
  const entries = JSON.parse(database).map(({ file, directory, command, arguments: list }) => ({ file, directory, words: withResponseFiles(list ?? wordsOf(command ?? ''), directory) }));
  const options = optionsIn(entries, env);
  const { own, now, named } = lookAt(projectRoot, { entries, options, env, before });
  const parts = partsOf(dir);
  const reached = parts.length === 0 ? new Set() : before && reachedSince({ before, now, own, entries, options, left: leftSince(dir, commands), recorded: () => recordedIncludes(dir) });
  for (const part of parts) if (reached === null || reached.has(fileOfPart(part))) fs.rmSync(path.join(dir, PARTS, part), { force: true });
  writeIfOther(path.join(dir, COMMANDS), JSON.stringify([...commands]));
  writeIfOther(path.join(dir, DATABASE), database);
  // Last, so that a start that ends halfway leaves the changes to the next one. Its time is that of the last start.
  fs.writeFileSync(path.join(dir, FILES), JSON.stringify([...now]));
  return { states: statesOf(now), named };
}

/**
 * What the files say now, and the names in them. They are the project's own, and every other that one of them or a command
 * names, whatever its ending is, also in an ignored folder that some path leads to. A build can leave tens of thousands of
 * files that nothing names, and those are not read. What is known of an unchanged file is not read again.
 */
function lookAt(projectRoot, { entries, options, env, before }) {
  const now = new Map();
  const add = (file, state) => now.set(file, before?.get(file)?.state === state ? before.get(file) : seen(file, state));
  const own = sourceFiles(projectRoot, 'cpp');
  for (const [file, state] of own) add(file, state);
  const paths = [...options, ...entries.flatMap(({ file, directory }) => [file, directory]), ...PATH_VARIABLES.map((name) => env[name] ?? ''), ...[...now.values()].flatMap(({ folders }) => folders)];
  const isNamed = namesFolder([...new Set(paths)].join('\n').replaceAll('\\', '/').toLowerCase());
  const byName = new Map();
  for (const file of allFiles(projectRoot, isNamed)) {
    const name = includeName(file);
    if (own.has(file)) continue;
    if (byName.has(name)) byName.get(name).push(file); else byName.set(name, [file]);
  }
  const named = new Set(entries.map(({ file }) => includeName(file)));
  for (const { names } of now.values()) for (const name of names) named.add(name);
  for (const name of named) {
    for (const file of byName.get(name) ?? []) { add(file, stateOf(file)); for (const next of now.get(file).names) named.add(next); }
  }
  return { own: [...own.keys()], now, named };
}

/** Whether a text has a folder in it, and not only the start of a longer name. */
const namesFolder = (text) => (folder) => {
  for (let at = text.indexOf(folder); at >= 0; at = text.indexOf(folder, at + 1)) if (!/[\w.+-]/u.test(text[at + folder.length] ?? '')) return true;
  return false;
};

const seen = (file, state) => { const says = readIncludes(file); return { ...says, state, lead: hash(says.lead) }; };
/** The sources that have no command any more. What only they compiled is in the index still. */
const leftSince = (dir, commands) => [...builtWith(dir)?.keys() ?? []].filter((file) => !commands.has(file));

/** The names of the files that a change since the last start can reach, or null when that is unknown. */
function reachedSince({ before, now, own, entries, options, left, recorded }) {
  const edited = changedBetween(statesOf(before), statesOf(now));
  if (edited.length === 0 && left.length === 0) return new Set();
  return reachOf([...edited, ...left], {
    led: [...edited.filter((file) => before.has(file) && before.get(file).lead !== now.get(file)?.lead), ...left],
    files: now,
    // In a file from elsewhere, clangd's record tells what such an include took.
    texts: () => own.map(joinedText),
    past: edited.filter((file) => before.has(file)).map((file) => [file, before.get(file).names]),
    recorded: recorded(),
    compiled: [...entries.map(({ file }) => file), ...left],
    options,
  });
}

const statesOf = (files) => new Map([...files].map(([file, { state }]) => [file, state]));
const withResponseFiles = (words, directory) => [...words, ...responseFiles(words, directory).flatMap((text) => wordsOf(text ?? ''))];

/** Every word of a command that does not name its own source, and what the .clangd files, the user's config and the environment add. */
function optionsIn(entries, env) {
  const configs = new Map();
  const everywhere = [textOf(userConfig(env)), ...OPTION_VARIABLES.map((name) => env[name])].filter(Boolean);
  return [...new Set([...everywhere, ...entries.flatMap(({ file, directory, words }) => {
    const own = path.basename(file).toLowerCase();
    return [...words.filter((word) => !word.toLowerCase().includes(own)), ...configsAbove(path.dirname(samePath(path.resolve(directory, file))), configs).map(([, text]) => text)];
  })])];
}

const startedAt = (dir) => { try { return fs.statSync(path.join(dir, FILES)).mtimeMs; } catch { return 0; } };
const latestFirst = (a, b) => startedAt(b) - startedAt(a);

/** The first of these folders that no session has, with the lock that keeps it. */
function firstFree(dirs) {
  for (const dir of dirs) {
    const lock = lockOf(dir);
    if (lock) return { dir, lock };
  }
  return null;
}

/**
 * The lock on a folder, or null when a session has it. It is the operating system's, so it ends with the process that holds it.
 * A clangd can outlive a process that was killed, and write what it was building, so its own id counts as well.
 */
function lockOf(dir) {
  if (isRunning(Number(textOf(path.join(dir, PROCESS))))) return null;
  const lock = new Database(path.join(dir, IN_USE), { timeout: 0 });
  try { lock.exec('BEGIN EXCLUSIVE'); return lock; } catch (error) {
    lock.close();
    if (error.code === 'SQLITE_BUSY') return null;
    throw error;
  }
}

function isRunning(pid) {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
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
  return [...new Set(value.split(path.delimiter).map((dir) => samePath(dir.trim()).replace(/(?<=.)\/+$/u, '')).filter(Boolean))];
}

/** What each source file is compiled with. The key is where the file is, however the database spells it. For a file that is
 *  there twice the order counts, because clangd takes the first. */
function commandsByFile(database) {
  const byFile = new Map();
  const configs = new Map();
  for (const { file, directory, command, arguments: list } of JSON.parse(database)) {
    const place = samePath(path.resolve(directory, file));
    const parts = list ?? wordsOf(command ?? '');
    byFile.set(place, [...(byFile.get(place) ?? []), hash([directory, command ?? null, list ?? null, responseFiles(parts, directory), configsAbove(path.dirname(place), configs)])]);
  }
  return byFile;
}

const samePath = (file) => (process.platform === 'win32' ? file.replaceAll('\\', '/').toLowerCase() : file);
const wordsOf = (text) => [...text.matchAll(/(?:[^\s"]|"[^"]*")+/gu)].map(([word]) => word.replaceAll('"', ''));

function textOf(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

/** The text of each `@file` among the words, and of those named in it. */
function responseFiles(words, directory, seen = new Set()) {
  return words.filter((word) => word.startsWith('@')).flatMap((word) => {
    const file = path.resolve(directory, word.slice(1));
    if (seen.has(file)) return [];
    seen.add(file);
    const text = textOf(file);
    return [text, ...responseFiles(wordsOf(text ?? ''), directory, seen)];
  });
}

/** The .clangd files that hold for a source file in `dir`, with their places: rules in them are relative to it. `known`
 *  keeps the answer for each folder. */
function configsAbove(dir, known) {
  if (!known.has(dir)) {
    const above = path.dirname(dir);
    known.set(dir, [[dir, textOf(path.join(dir, '.clangd'))], ...(above === dir ? [] : configsAbove(above, known))].filter(([, text]) => text !== null));
  }
  return known.get(dir);
}

function userConfig(env) {
  const base = process.platform === 'win32' ? env.LOCALAPPDATA ?? ''
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Preferences') : env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
  return path.join(base, 'clangd', 'config.yaml');
}

/** A folder that was never there, with a copy of the index in `from`. One whose list of commands is lost is not taken again. */
function newFolder(codeIntelDir, environment, from) {
  let n = 1;
  while (fs.existsSync(path.join(codeIntelDir, `${PREFIX}${environment}-${n}`))) n += 1;
  const dir = path.join(codeIntelDir, `${PREFIX}${environment}-${n}`);
  fs.mkdirSync(path.join(dir, PARTS), { recursive: true });
  const lock = lockOf(dir);
  try {
    for (const part of from ? partsOf(from) : []) copy(path.join(from, PARTS, part), path.join(dir, PARTS, part));
    for (const name of from ? [FILES, COMMANDS] : []) copy(path.join(from, name), path.join(dir, name));
    return { dir, lock };
  } catch (error) { lock.close(); throw error; }
}

/** The clangd that uses the folder replaces its files while we copy; one that is gone just now is built again. */
function copy(from, to) {
  try { fs.copyFileSync(from, to); } catch (error) { if (!['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error; }
}

/** The commands a folder's index is built with, or null when that is unknown. */
const builtWith = (dir) => mapIn(path.join(dir, COMMANDS));

function mapIn(file) {
  try { return new Map(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { return null; }
}

/** Whether an index built with `built` holds for `commands`: no source of it has another command now. */
const agrees = (commands, built) => built !== null
  && [...commands].every(([file, now]) => !built.has(file) || built.get(file).join() === now.join());

/** Another session may be reading the file, so it is replaced in one step. */
function writeIfOther(file, text) {
  if (textOf(file) === text) return;
  const next = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(next, text);
  fs.renameSync(next, file);
}
