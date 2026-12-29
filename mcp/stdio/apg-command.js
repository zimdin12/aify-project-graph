import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APG = resolve(fileURLToPath(import.meta.url), '..', '..', '..').replaceAll('\\', '/');

/** A command of this checkout that runs from any folder: `apg` is on no PATH, so advice that says `apg index` fails. */
export const apgCommand = (args, script = 'bin/apg.js') => `node "${APG}/${script}" ${args}`;
export const quotedPath = (path) => `"${String(path).replaceAll('\\', '/')}"`;
