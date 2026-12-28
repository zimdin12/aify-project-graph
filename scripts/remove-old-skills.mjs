#!/usr/bin/env node
// Lists the copies of APG's retired skills in every agent's skills folder on this computer. With --remove it deletes
// those that equal a version this repository shipped. Any other copy is named and left (lib/retired-skills.mjs).
//
// Exits 0 when none of ours is left, 1 when some are.
import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyRetired, isOurs, RETIRED_SKILLS } from './lib/retired-skills.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));

// Every skills folder there may be, not the one an environment variable names: Hermes had two, with different versions.
const skillsIn = (...homes) => homes.filter(Boolean).map((home) => join(home, 'skills'));
const FOLDERS = {
  'claude-code': skillsIn(join(homedir(), '.claude')),
  codex: skillsIn(join(homedir(), '.codex'), process.env.CODEX_HOME),
  hermes: skillsIn(join(homedir(), '.hermes'), process.env.HERMES_HOME),
  cursor: [...skillsIn(join(homedir(), '.cursor')), process.env.CURSOR_SKILLS_DIR].filter(Boolean),
};

const copies = () => Object.entries(FOLDERS).flatMap(([runtime, roots]) => [...new Set(roots.map((root) => resolve(root)))]
  .flatMap((root) => RETIRED_SKILLS.map((name) => classifyRetired({ repo: REPO, runtime, root, name })).filter(Boolean)
    .map((copy) => ({ ...copy, path: join(root, copy.name) }))));

if (process.argv.includes('--remove')) {
  for (const { path } of copies().filter(isOurs)) {
    rmSync(path, { recursive: true });
    console.log(`removed  ${path}`);
  }
}
const left = copies(); // read again, so what is printed is what is there
for (const copy of left) console.log(`${isOurs(copy) ? 'ours    ' : 'not ours'} ${copy.path}: ${copy.detail}`);
const ours = left.filter(isOurs).length;
if (ours) console.log(`${ours} to remove: run this again with --remove`);
else console.log('no skill of ours is left');
process.exit(ours ? 1 : 0);
