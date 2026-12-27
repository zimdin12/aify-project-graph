// clangd keeps its index beside the compile database it is started with, and uses a part of it again while the source
// file is unchanged. It does not notice that the setup changed: an index built without the Microsoft headers misses
// every call through a std::unique_ptr, and with the headers back it still answered 1 use of 10, ready.
//
// So each setup has its own folder, with its own copy of the database and its own index. Two sessions with different
// setups, one of an older version included, never write into the same index, whenever they start and however long they
// live. A setup is the clangd program, the variables and trusted compilers that decide which headers it finds, and the
// command of every file. A file that is new in the database does not make a new setup, or each one would cost a rebuild.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DATABASE = 'compile_commands.json';
const COMMANDS = 'commands.json';
const USED = 'last-start.txt';
const PREFIX = 'clangd-';
/** Longer than any session or provider worker lives: a folder in use must never go, its clangd would lose the flags. */
const UNUSED_DAYS = 30;
/** What a compiler reads from the environment to find headers (paths), and extra options (as they are). */
const PATH_VARIABLES = ['INCLUDE', 'EXTERNAL_INCLUDE', 'CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH'];
const OPTION_VARIABLES = ['CL', '_CL_'];

const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** The folder to start clangd with for this database: one built with the same setup, or a new one. */
export function databaseDirOfSetup({ codeIntelDir, databasePath, command, queryDriver = null, env = process.env }) {
  const text = fs.readFileSync(databasePath, 'utf8');
  const commands = commandsByFile(text);
  const environment = hash([programOf(command, env), queryDriver, PATH_VARIABLES.map((name) => pathList(env[name])), OPTION_VARIABLES.map((name) => env[name] ?? '')]);
  const known = setupDirs(codeIntelDir).filter((dir) => path.basename(dir).startsWith(`${PREFIX}${environment}-`));
  const dir = known.find((candidate) => agrees(commands, builtWith(candidate))) ?? path.join(codeIntelDir, `${PREFIX}${environment}-${hash([...commands])}`);
  fs.mkdirSync(dir, { recursive: true });
  // Files that left the database stay in the list: parts of the index still come from their old commands.
  writeIfOther(path.join(dir, COMMANDS), JSON.stringify([...new Map([...builtWith(dir) ?? [], ...commands])]));
  writeIfOther(path.join(dir, DATABASE), text);
  fs.writeFileSync(path.join(dir, USED), new Date().toISOString());
  removeUnused(codeIntelDir, dir);
  return dir;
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

/** What each file is compiled with, where: relative include paths start at the directory. A file can be there twice. */
function commandsByFile(text) {
  const byFile = new Map();
  for (const { file, directory, command, arguments: list } of JSON.parse(text)) {
    byFile.set(file, [...(byFile.get(file) ?? []), hash([directory, command ?? null, list ?? null])].sort());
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

/** Folders of setups nobody started with for long, and the index of the versions that kept one for all setups. */
function removeUnused(codeIntelDir, current) {
  const before = Date.now() - UNUSED_DAYS * 86_400_000;
  const lastUse = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return Date.now(); } };
  const unused = setupDirs(codeIntelDir).filter((dir) => dir !== current && lastUse(path.join(dir, USED)) < before);
  const shared = path.join(codeIntelDir, '.cache');
  if (lastUse(path.join(shared, 'clangd', 'index')) < before) unused.push(shared);
  for (const dir of unused) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the next start tries again */ } }
}
