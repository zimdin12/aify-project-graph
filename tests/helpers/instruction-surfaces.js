// Every text an agent reads as instructions from this repo: README, AGENTS and the install guide. DERIVED from the tree,
// so a new guide is covered by every guard that uses this without editing the guard (#16).
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const DOCUMENTS = readdirSync(ROOT).filter((f) => /^(README|AGENTS)\.md$|^install.*\.md$/u.test(f)).map((f) => join(ROOT, f));
export const SURFACES = DOCUMENTS;

export const repoPath = (file) => relative(ROOT, file).replaceAll('\\', '/');
