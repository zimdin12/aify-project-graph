// The files a language server has open. It answers from its own copy of such a file, not from the disk, and ignores a notice
// that the file was edited, so each edit has to be sent to it.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Open a file, or send what changed in it since it was sent. Returns its uri. */
export async function openIfNeeded(session, file) {
  const abs = path.isAbsolute(file) ? file : path.join(session.projectRoot, file);
  const uri = pathToFileURL(abs).toString();
  if (!session.openDocState) session.openDocState = new Map();
  let stat = null;
  try { stat = fs.statSync(abs); } catch { /* missing file — handled below */ }

  if (session.openedUris.has(uri)) { await sendIfEdited(session, uri, abs, stat); return uri; }

  let text = '';
  try { text = fs.readFileSync(abs, 'utf8'); } catch { /* leave empty */ }
  // Same rule on the open path: the state is written only after the send succeeds, and it
  // carries the hash of the bytes that were sent. A throw here propagates (it always has), so
  // there is no swallowed-failure branch to guard — but the carrier must still be recorded, or
  // a receipt would have nothing truthful to bind to.
  await session.client.didOpen(uri, session.language, text);
  session.openedUris.add(uri);
  session.docSyncFailures?.delete(uri);
  session.openDocState.set(uri, {
    version: 1,
    mtimeMs: stat?.mtimeMs ?? 0,
    size: stat?.size ?? 0,
    sentSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    sentBytes: Buffer.byteLength(text, 'utf8'),
  });
  return uri;
}

/** Send every open file that was edited, whichever file the question names, and close the ones that are gone. */
export async function syncOpenFiles(session) {
  for (const uri of [...session.openedUris]) {
    const abs = fileURLToPath(uri);
    const stat = fs.statSync(abs, { throwIfNoEntry: false });
    if (stat) await sendIfEdited(session, uri, abs, stat);
    else await close(session, uri);
  }
}

async function sendIfEdited(session, uri, abs, stat) {
  // Already open. Audit 2026-06-12 B2: re-sync if the file changed on disk
  // since we last sent it, otherwise the server answers references/diagnostics/
  // hierarchy against STALE text (drifted line/col, and exhaustive:true on code
  // that no longer exists). Cheap stat (mtime+size) gates the re-read.
  const prev = session.openDocState.get(uri);
  const cur = stat ? { mtimeMs: stat.mtimeMs, size: stat.size } : null;
  const changed = cur && (!prev || prev.mtimeMs !== cur.mtimeMs || prev.size !== cur.size);
  if (changed) {
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch { /* leave empty */ }
    const version = (prev?.version || 1) + 1;
    // ⛔ THE FAILURE WAS SWALLOWED AND THE STATE UPDATED ANYWAY. the reviewer, reading for
    // the receipt's carrier binding: `didChange` threw, the catch dropped it, and the very
    // next line recorded the new version/mtime/size as though the server had accepted it. So
    // our record said "synced" while clangd still held the OLD text — and every answer after
    // that was against text nobody could see was stale.
    //
    // ⇒ Record ONLY what was successfully sent, and remember the failure. `sentSha256` is the
    // exact carrier: a hash of the bytes the server actually received, not of whatever is on
    // disk when someone asks later. A post-hoc disk read is a LOOKALIKE, and binding a claim
    // to a lookalike is the side-channel defect that made the first receipt replay pass.
    let sent = false;
    try {
      await session.client.didChange(uri, text, version);
      sent = true;
    } catch (err) {
      if (!session.docSyncFailures) session.docSyncFailures = new Map();
      session.docSyncFailures.set(uri, String(err?.message || err));
    }
    if (sent) {
      session.docSyncFailures?.delete(uri);
      session.openDocState.set(uri, {
        version,
        mtimeMs: cur.mtimeMs,
        size: cur.size,
        sentSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
        sentBytes: Buffer.byteLength(text, 'utf8'),
      });
    }
  }
}

/**
 * Close every open file but `files`. A server answers from its own copy of an open file, so a file left open from an
 * earlier question gives old lines once somebody edits it, and a session that lives for days would keep collecting them.
 * Called after `files` are opened, never before: a TypeScript server drops a project none of whose files is open.
 */
export async function closeOtherFiles(session, files) {
  const named = new Set(files.map((file) => pathToFileURL(path.isAbsolute(file) ? file : path.join(session.projectRoot, file)).toString()));
  for (const uri of [...session.openedUris]) {
    if (named.has(uri)) continue;
    await close(session, uri);
  }
}

async function close(session, uri) {
  await session.client.didClose(uri);
  session.openedUris.delete(uri);
  session.openDocState?.delete(uri);
  session.docSyncFailures?.delete(uri);
}
