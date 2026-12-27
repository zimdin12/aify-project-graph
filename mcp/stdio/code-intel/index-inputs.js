// Whether a stored index of clangd still holds for the files on disk.
//
// clangd builds the part of a source file again when that file changed, and nothing else. So after an edit of a header the
// files that include it keep their old calls, and clangd says ready. Which parts such an edit can reach is not worked out
// here: a header can change what any later line means, and each rule for that we tried left an old answer somewhere. The
// index is built again as a whole, with one exception that clangd gets right: a source file that nobody includes, and
// that is the same up to its last include, so that the headers it reads mean what they did.
//
// Which files count is not guessed from the text either: clangd records every file it read. The text only says which files
// would be read if they were there.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { recordOf, samePath } from './index-parts.js';
import { filesOf, isHeader } from './source-files.js';

export const INPUTS = 'inputs.json';
const SAME = 'same';
const SOURCES = 'sources';
const ALL = 'all';

/** Every line that can take part in an include, with no rule for how one is written. */
const LINE = /^.*(?:\b|_)(?:include|include_next|import|embed|define)\b.*$/gmu;
const NAMED = /"([^"\r\n]+)"|<([^<>\r\n]+)>|([^\s"'<>(),;:*?|=]+\.[\w+]+)/gu;
const nameOf = (file) => path.posix.basename(file.replaceAll('\\', '/')).toLowerCase();

/**
 * The inputs of the index in `dir`. `sources` are the files with a command, by their one spelling, `folders` the ones that a
 * compiler looks for includes in, and `forced` the files that an option includes.
 *   holds()     nothing changed that counts
 *   needsAll()  the whole index must be built again. If not, clangd itself builds what changed.
 *   unseen()    clangd has read files since the last answer, so that one says nothing about those
 *   save()      from now on compare with the files as they are now. Call it before clangd starts.
 */
export function inputsOf({ dir, projectRoot, sources, folders, forced }) {
  const record = recordOf(dir);
  const texts = new Map();
  let before = load(path.join(dir, INPUTS));
  return {
    // A record that cannot be read leaves the sources to compare. The next start then builds all again.
    holds: () => { record.read(); return verdict() === SAME; },
    needsAll: () => !record.read() || verdict() === ALL,
    unseen: record.grew,
    save,
  };

  function verdict() {
    if (before === null) return ALL;
    const disk = lookAtDisk();
    if (existenceChanged(disk)) return ALL;
    const edited = [...inputs()].filter(([key, file]) => isEdited(key, disk.look(file)));
    if (edited.length === 0) return SAME;
    return edited.every(([key, file]) => isLeftToClangd(key, file, disk)) ? SOURCES : ALL;
  }

  /** What the index is built from, and what it will be: a source that has no part yet. */
  function inputs() { return new Map([...sources, ...record.files]); }

  /** A file that is not in the last look was read by clangd since then, so it is the same if it is older than that. */
  function isEdited(key, { state, time }) {
    const known = before.files.get(key);
    return known ? known.state !== state : record.files.has(key) && time >= before.time;
  }

  function isLeftToClangd(key, file, disk) {
    return sources.has(key) && !record.included.has(key) && before.files.get(key)?.lead === textOf(key, file, disk).lead;
  }

  /** Whether a file that an include names has come or gone. It can be one that no compiler found until now. */
  function existenceChanged(disk) {
    const { there, isOpen, places } = presentFiles(disk);
    if ([...before.present].some((file) => !there.has(file) && !disk.look(file).isFile)) return true;
    const isNew = (file) => (isOpen.has(samePath(file)) ? isHeader(file) || before.names.has(nameOf(file)) : before.asked.has(places.get(file)));
    // One that is only looked for since clangd read more files may have been there all along.
    return [...there].some((file) => !before.present.has(file) && (isNew(file) || disk.look(file).time >= before.time));
  }

  /**
   * `names`, everything the files of the project name, `asked`, the includes of those outside ignored folders, and `there`, the headers of the project, the files with such a name, and
   * those at every place where an include in it is looked for, such as the folder a build makes headers in. Also when the
   * compiler found one elsewhere: a new one can come before that. For what is in an ignored folder itself, such as a
   * downloaded library, a new file is looked for only in the project.
   */
  function presentFiles(disk) {
    const open = filesOf(projectRoot);
    const isOpen = new Set(open.map(samePath));
    const says = [...inputs()].filter(([, file]) => isBelow(projectRoot, file)).map(([key, file]) => [file, textOf(key, file, disk).operands]);
    const names = new Set(says.flatMap(([, operands]) => operands.map(nameOf)));
    const own = says.filter(([file]) => isOpen.has(samePath(file)));
    const asked = new Set([...forced, ...own.flatMap(([, operands]) => operands)]);
    const all = byFolder(asked);
    const places = new Map([...own.map(([file, operands]) => [path.dirname(file), byFolder(operands)]), ...folders.map((folder) => [folder, all])]
      .flatMap(([folder, operands]) => filesAt(folder, operands, disk)));
    return { names, asked, isOpen, places, there: new Set([...open.filter((file) => isHeader(file) || names.has(nameOf(file))), ...places.keys()]) };
  }

  /** The includes of a file, read again only when it changed. */
  function textOf(key, file, disk) {
    const { state } = disk.look(file);
    const known = [texts.get(key), before?.files.get(key)].find((each) => each?.state === state && each.operands);
    if (!known) texts.set(key, { state, ...readIncludes(file) });
    return known ?? texts.get(key);
  }

  function save() {
    const time = timeOnDisk(path.join(dir, INPUTS));
    record.read();
    const disk = lookAtDisk();
    const { names, asked, there } = presentFiles(disk);
    const files = [...inputs()].map(([key, file]) => [key, isBelow(projectRoot, file) ? textOf(key, file, disk) : { state: disk.look(file).state }]);
    fs.writeFileSync(path.join(dir, INPUTS), JSON.stringify({ time, files, names: [...names], asked: [...asked], present: [...there] }));
    before = load(path.join(dir, INPUTS));
  }
}

/** Includes by the folder that is written in them. */
function byFolder(operands) {
  const groups = new Map();
  for (const operand of operands) {
    const folder = path.dirname(operand);
    if (!groups.has(folder)) groups.set(folder, []);
    groups.get(folder).push(operand);
  }
  return groups;
}

/** The files that these includes find from a folder, each with its include. */
function filesAt(folder, groups, disk) {
  return [...groups].flatMap(([below, operands]) => {
    const place = path.join(folder, below);
    const names = disk.list(place);
    return names.size === 0 ? [] : operands.filter((operand) => names.has(samePath(path.basename(operand))))
      .map((operand) => [path.join(place, path.basename(operand)), operand]).filter(([file]) => disk.look(file).isFile);
  });
}

/** The disk for one answer: each file is looked at once, and each folder is listed once. */
function lookAtDisk() {
  const looks = new Map();
  const lists = new Map();
  const lookOnce = (file) => { if (!looks.has(file)) looks.set(file, look(file)); return looks.get(file); };
  const list = (folder) => { if (!lists.has(folder)) lists.set(folder, namesIn(folder)); return lists.get(folder); };
  return { look: lookOnce, list };
}

function namesIn(folder) {
  try { return new Set(fs.readdirSync(folder).map(samePath)); } catch { return new Set(); }
}

/** The time now by the clock that the files get theirs from. It leaves the file empty: a start that ends here has not looked. */
function timeOnDisk(file) {
  fs.writeFileSync(file, '');
  return fs.statSync(file).mtimeMs;
}

function load(file) {
  try {
    const { time, files, names, asked, present } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { time, files: new Map(files), names: new Set(names), asked: new Set(asked), present: new Set(present) };
  } catch { return null; }
}

/** When a file last changed, also by a copy that keeps the time of the text. One that is gone has changed just now. */
function look(file) {
  try {
    const stat = fs.statSync(file);
    return { state: `${stat.mtimeMs}:${stat.size}`, time: Math.max(stat.mtimeMs, stat.ctimeMs), isFile: stat.isFile() };
  } catch { return { state: null, time: Infinity, isFile: false }; }
}

const isBelow = (folder, file) => samePath(file).startsWith(`${samePath(path.resolve(folder)).replace(/[\\/]$/u, '')}${process.platform === 'win32' ? '/' : path.sep}`);

/** `operands`, everything in a file that can name a file to include, and `lead`, one value for its text up to the last include. */
export function readIncludes(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8').replace(/\\\r?\n/gu, ''); } catch { /* it is gone */ }
  const lines = [...text.matchAll(LINE)];
  const last = lines.filter(([line]) => !/\bdefine\b/u.test(line) || /(?:\b|_)(?:include|include_next|import|embed)\b/u.test(line)).at(-1);
  const lead = last ? text.slice(0, last.index + last[0].length) : '';
  return {
    operands: [...new Set(lines.flatMap(([line]) => [...line.matchAll(NAMED)].map(([, quoted, angled, bare]) => quoted ?? angled ?? bare)))],
    lead: crypto.createHash('sha256').update(lead).digest('hex').slice(0, 16),
  };
}
