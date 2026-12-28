// The part of a build that reads the source files into the graph: their nodes, the links inside each file, and the
// references that still have to be resolved.
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { extractFile } from '../ingest/extractors/generic.js';
import { getLanguageConfig, hasLanguageConfig } from '../ingest/languages/index.js';
import { upsertEdge } from '../storage/edges.js';
import { upsertNode } from '../storage/nodes.js';
import { appendAll } from '../util/append-all.js';

const EXTRACTION_CHUNK_SIZE = 500;
/** A larger file is not read into the graph: it is generated or a whole library, and would cost seconds. */
export const MAX_FILE_BYTES = 1_000_000;

/**
 * Reads `files` into an empty graph. A file whose text `store` knows is not parsed again.
 *
 * Returns the `refs` to resolve, the files `parsed`, and the files `skipped` with the phase and the reason. A skipped
 * file is absent from the graph, so each is named: a build that cannot say what it failed to read reports only that it
 * finished.
 *
 * The rows of up to 500 files share a savepoint. When a write fails, that savepoint is undone and all its files are
 * named, not only the one that failed. Their references go with them: kept, they would become links from nodes that do
 * not exist.
 */
export async function readFilesIntoGraph({ db, transaction, store, repoRoot, files }) {
  const refs = [];
  const parsed = [];
  const skipped = [];
  let chunk = { files: [], refs: [], parsed: [] };
  const endChunk = () => {
    transaction.commitChunk();
    appendAll(refs, chunk.refs);
    appendAll(parsed, chunk.parsed);
    chunk = { files: [], refs: [], parsed: [] };
  };

  transaction.beginChunk();
  for (const file of files) {
    if (!hasLanguageConfig(file)) continue;
    const read = await readOne({ store, repoRoot, file });
    if (read.gone) continue;
    if (read.problem) { skipped.push({ file, ...read.problem }); continue; }
    chunk.files.push(file);
    try {
      if (read.source !== undefined) {
        store.write(file, read.source, read.extracted);
        chunk.parsed.push(file);
      }
      for (const node of read.extracted.nodes) upsertNode(db, node);
      for (const edge of read.extracted.edges) upsertEdge(db, edge);
      // One generated or vendored file can carry more references than a call takes arguments.
      appendAll(chunk.refs, read.extracted.refs);
    } catch (err) {
      const reason = shortReason(err);
      for (const lost of chunk.files) {
        skipped.push({ file: lost, phase: 'chunk_rollback', reason: lost === file ? reason : `rolled back with the chunk containing ${file}: ${reason}` });
      }
      transaction.rollbackChunk();
      transaction.beginChunk();
      chunk = { files: [], refs: [], parsed: [] };
      continue;
    }
    if (chunk.files.length >= EXTRACTION_CHUNK_SIZE) {
      endChunk();
      transaction.beginChunk();
    }
  }
  endChunk();
  return { refs, parsed, skipped };
}

/** What one file holds: `extracted`, with its `source` when it had to be parsed; or a `problem`; or `gone`. */
async function readOne({ store, repoRoot, file }) {
  let source;
  try {
    const { size } = await stat(join(repoRoot, file));
    if (size > MAX_FILE_BYTES) return { problem: { phase: 'too_large', reason: `${Math.round(size / 1024)} KB exceeds the 1000 KB per-file extraction cap` } };
    source = await readFile(join(repoRoot, file), 'utf8');
  } catch (err) {
    return err?.code === 'ENOENT' ? { gone: true } : { problem: { phase: 'read', reason: shortReason(err?.code ?? err) } };
  }
  const known = store.read(file, source);
  if (known) return { extracted: known };
  try {
    return { extracted: extractFile({ filePath: file, source, config: getLanguageConfig(file) }), source };
  } catch (err) {
    // The code tells an extractor's refusal, a defect to look at, from a syntax error in somebody's file.
    return { problem: { phase: 'extract', code: err?.code ?? 'EXTRACTION_FAILED', reason: shortReason(err) } };
  }
}

const shortReason = (err) => String(err?.message ?? err).slice(0, 120);
