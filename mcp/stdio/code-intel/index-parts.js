// The parts clangd stores its index in, one file for each source file and header. Each records its file and the ones that
// file includes, as the compiler took them. Together they name every file the index was built from, however it was
// included, whatever its ending is and wherever it stands.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

/** Where clangd keeps the parts, below the folder of its database. */
export const PARTS = path.join('.cache', 'clangd', 'index');

/** One spelling for a place on disk. */
export const samePath = (file) => (process.platform === 'win32' ? file.replaceAll('\\', '/').toLowerCase() : file);

/**
 * What the parts in a folder record. `read` takes up the parts that are new since the last time, and says whether all could
 * be read; `grew` whether there are new ones. `files` maps each file by its one spelling to its path, and `included` holds
 * the ones that another file includes.
 */
export function recordOf(dir) {
  const place = path.join(dir, PARTS);
  const times = new Map();
  let folderTime = null;
  const record = { files: new Map(), included: new Set(), grew: () => timeOf(place) !== folderTime, read };
  return record;

  function read() {
    if (!record.grew()) return true;
    const now = timeOf(place);
    for (const part of partsOf(dir)) {
      const file = path.join(place, part);
      const time = timeOf(file);
      if (time === null || times.get(part) === time) continue;
      try { take(filesIn(fs.readFileSync(file))); } catch (error) { if (['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(error.code)) continue; return false; }
      times.set(part, time);
    }
    if (partsOf(dir).every((part) => times.has(part))) folderTime = now;
    return true;
  }

  function take(found) {
    for (const [address, includes] of found) {
      for (const each of [address, ...includes]) { const file = fileURLToPath(each); record.files.set(samePath(file), file); }
      for (const each of includes) record.included.add(samePath(fileURLToPath(each)));
    }
  }
}

export const partsOf = (dir) => { try { return fs.readdirSync(path.join(dir, PARTS)).filter((name) => name.endsWith('.idx')); } catch { return []; } };

function timeOf(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return null; }
}

/** The files in a part, each with its includes, as addresses. A part is a RIFF file: "stri" holds the strings, "srcs" for each file its flags, address, digest and includes. */
function filesIn(bytes) {
  const chunks = chunksOf(bytes);
  const strings = stringsIn(chunks.get('stri'));
  const read = readerOf(chunks.get('srcs'));
  const found = [];
  while (!read.done()) {
    read.skip(1);
    const file = strings[read.number()];
    read.skip(8);
    found.push([file, Array.from({ length: read.number() }, () => strings[read.number()])]);
  }
  if (found.length === 0 || !found.flat(2).every((address) => address?.startsWith('file:'))) throw new Error('not the format this reads');
  return found;
}

function chunksOf(bytes) {
  if (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'CdIx') throw new Error('not a part of an index');
  const chunks = new Map();
  for (let at = 12; at < bytes.length;) {
    const length = bytes.readUInt32LE(at + 4);
    chunks.set(bytes.toString('latin1', at, at + 4), bytes.subarray(at + 8, at + 8 + length));
    at += 8 + length + (length % 2);
  }
  return chunks;
}

/** The strings end with a zero each. The number before them is their length unpacked, or 0 when they are not packed. */
function stringsIn(bytes) {
  const text = bytes.readUInt32LE(0) === 0 ? bytes.subarray(4) : zlib.inflateSync(bytes.subarray(4));
  return text.toString('utf8').split('\0');
}

function readerOf(bytes) {
  let at = 0;
  const next = () => { if (at >= bytes.length) throw new Error('ends too early'); at += 1; return bytes[at - 1]; };
  return {
    done: () => at === bytes.length,
    skip: (count) => { at += count; },
    /** Seven bits in each byte, the lowest first; the eighth says that more follow. */
    number: () => {
      let value = 0;
      for (let unit = 1; ; unit *= 128) { const byte = next(); value += (byte % 128) * unit; if (byte < 128) return value; }
    },
  };
}
