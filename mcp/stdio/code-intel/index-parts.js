// The parts clangd stores its index in, one file for each source file and header, and the includes that each records: the
// ones the compiler took when it built the part. That holds whatever way an include was written, and also after it is gone.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/** Where clangd keeps the parts below the folder of its database, and the name of one: its file and a hash of the path. */
export const PARTS = path.join('.cache', 'clangd', 'index');
const PART = /^(.+)\.[0-9A-F]+\.idx$/iu;

export const partsOf = (dir) => { try { return fs.readdirSync(path.join(dir, PARTS)).filter((name) => PART.test(name)); } catch { return []; } };
/** The name of the file that a part is about. */
export const fileOfPart = (part) => PART.exec(part)[1].toLowerCase();

/** For each part of the index the address of its file and of the files it includes, or null when one cannot be read. */
export function recordedIncludes(dir) {
  try { return partsOf(dir).flatMap((part) => includesIn(fs.readFileSync(path.join(dir, PARTS, part)))); } catch { return null; }
}

/** A part is a RIFF file. "stri" holds the strings, "srcs" for each file its flags, address, digest and includes. */
function includesIn(bytes) {
  const chunks = chunksOf(bytes);
  const strings = stringsIn(chunks.get('stri'));
  const read = readerOf(chunks.get('srcs'));
  const found = [];
  while (!read.done()) {
    read.skip(1);
    const file = strings[read.number()];
    read.skip(8);
    const includes = Array.from({ length: read.number() }, () => strings[read.number()]);
    if (![file, ...includes].every((address) => address?.startsWith('file:'))) throw new Error('not the format this reads');
    if (includes.length > 0) found.push([file, includes]);
  }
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
