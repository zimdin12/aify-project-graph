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
 * The inputs of the index in `dir`. `sources` are the files with a command, by their one spelling, and `folders` the include
 * folders of the project.
 *   holds()     nothing changed that counts
 *   needsAll()  the whole index must be built again. If not, clangd itself builds what changed.
 *   unseen()    clangd has read files since the last answer, so that one says nothing about those
 *   save()      from now on compare with the files as they are now. Call it before clangd starts.
 */
export function inputsOf({ dir, projectRoot, sources, folders }) {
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
    if (before === null || existenceChanged()) return ALL;
    const edited = [...inputs()].filter(([key, file]) => isEdited(key, file));
    if (edited.length === 0) return SAME;
    return edited.every(([key, file]) => isLeftToClangd(key, file)) ? SOURCES : ALL;
  }

  /** What the index is built from, and what it will be: a source that has no part yet. */
  function inputs() { return new Map([...sources, ...record.files]); }

  /** A file that is not in the last look was read by clangd since then, so it is the same if it is older than that. */
  function isEdited(key, file) {
    const known = before.files.get(key);
    const now = look(file);
    return known ? known.state !== now.state : record.files.has(key) && now.time >= before.time;
  }

  function isLeftToClangd(key, file) {
    return sources.has(key) && !record.included.has(key) && before.files.get(key)?.lead === textOf(key, file).lead;
  }

  /** Whether a file that an include names has come or gone. It can be one that no compiler found until now. */
  function existenceChanged() {
    const there = present(namesNow());
    if ([...before.present].some((file) => !there.has(file) && !look(file).isFile)) return true;
    return [...there].some((file) => !before.present.has(file) && (isHeader(file) || before.names.has(nameOf(file)) || look(file).time >= before.time));
  }

  function namesNow() { return new Set(says().flatMap(({ operands }) => operands.map(nameOf))); }

  /** What the files of the project say that count. */
  function says() {
    return [...inputs()].filter(([, file]) => isBelow(projectRoot, file)).map(([key, file]) => ({ file, ...textOf(key, file) }));
  }

  /** The headers of the project, the files an include names, and those it would find in an include folder that a look at the project leaves out. */
  function present(names) {
    const found = new Set([...record.files.values(), ...sources.values()].map(nameOf));
    const missing = says().map(({ file, operands }) => [path.dirname(file), operands.filter((operand) => !found.has(nameOf(operand)))]);
    const all = [...new Set(missing.flatMap(([, operands]) => operands))];
    const places = new Set([...missing, ...folders.map((folder) => [folder, all])].flatMap(([folder, operands]) => operands.map((operand) => path.resolve(folder, operand))));
    return new Set([...filesOf(projectRoot).filter((file) => isHeader(file) || names.has(nameOf(file))), ...[...places].filter((file) => look(file).isFile)]);
  }

  /** The includes of a file, read again only when it changed. */
  function textOf(key, file) {
    const { state } = look(file);
    const known = [texts.get(key), before?.files.get(key)].find((each) => each?.state === state && each.operands);
    if (!known) texts.set(key, { state, ...readIncludes(file) });
    return known ?? texts.get(key);
  }

  function save() {
    record.read();
    const names = namesNow();
    const files = [...inputs()].map(([key, file]) => [key, isBelow(projectRoot, file) ? textOf(key, file) : { state: look(file).state }]);
    fs.writeFileSync(path.join(dir, INPUTS), JSON.stringify({ files, names: [...names], present: [...present(names)] }));
    before = load(path.join(dir, INPUTS));
  }
}

/** The time of the file is the time of the look. It was written before clangd started. */
function load(file) {
  try {
    const { files, names, present } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { files: new Map(files), names: new Set(names), present: new Set(present), time: fs.statSync(file).mtimeMs };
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
