// What was read from each source file, kept so that a refresh need not parse a file again whose text did not change.
//
// Links between files are never kept: what a call points to depends on every name in the project, so each build works
// them out from all files. What is read from one file depends on its path, its text and the extractor, and on nothing
// else, and those are the key. So a build with this store and one without it give the same graph.
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

export const FILE_EXTRACTIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS file_extractions (
    file_path TEXT PRIMARY KEY,
    key TEXT NOT NULL,
    extraction BLOB NOT NULL
  ) WITHOUT ROWID;
`;

export class ExtractionStore {
  #db;

  #version;

  #read;

  #write;

  /** `version` names the extractor and its parsers; what another version read is not used. The database must have the table. */
  constructor(db, version) {
    this.#db = db;
    this.#version = version;
    this.#read = db.raw.prepare('SELECT extraction FROM file_extractions WHERE file_path = ? AND key = ?');
    this.#write = db.raw.prepare('INSERT OR REPLACE INTO file_extractions (file_path, key, extraction) VALUES (?, ?, ?)');
  }

  /** The store of a database that is only read, or null when its last build kept none. */
  static existing(db, version) {
    return db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'file_extractions'") ? new ExtractionStore(db, version) : null;
  }

  /** The store of a database that may not have one yet. */
  static create(db, version) {
    db.exec(FILE_EXTRACTIONS_TABLE_SQL);
    return new ExtractionStore(db, version);
  }

  /** What was read from this text of this file, or null. */
  read(filePath, source) {
    const row = this.#read.get(filePath, this.#keyOf(source));
    if (!row) return null;
    // A damaged row costs one more parse. Thrown, it would keep the file out of the graph at every refresh.
    try { return JSON.parse(inflateRawSync(row.extraction).toString('utf8')); } catch { return null; }
  }

  write(filePath, source, extracted) {
    this.#write.run(filePath, this.#keyOf(source), deflateRawSync(JSON.stringify(extracted), { level: 1 }));
  }

  /** Forgets every file that is not among `filePaths`. */
  keepOnly(filePaths) {
    const kept = new Set(filePaths);
    for (const { file_path: filePath } of this.#db.all('SELECT file_path FROM file_extractions')) {
      if (!kept.has(filePath)) this.#db.run('DELETE FROM file_extractions WHERE file_path = $filePath', { filePath });
    }
  }

  clear() { this.#db.exec('DELETE FROM file_extractions'); }

  #keyOf(source) { return createHash('sha256').update(this.#version).update('\0').update(source).digest('hex'); }
}
