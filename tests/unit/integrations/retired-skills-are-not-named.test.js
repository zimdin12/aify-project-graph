// Nothing an agent or user reads may send them to a retired skill: the command no longer exists.
//
// The population is every tracked file that ships instructions or prints text. Dated records (docs/, CHANGELOG) keep
// the old names, because they describe what existed then.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT, SURFACES, repoPath } from '../../helpers/instruction-surfaces.js';
import { RETIRED_SKILLS } from '../../../scripts/lib/retired-skills.mjs';

const THE_LIST_ITSELF = 'scripts/lib/retired-skills.mjs';
const PRINTS_TEXT = ['mcp', 'scripts', 'bin', 'docs/schemas', 'docs/examples', 'docs/known-limitations.md'];
// 'aify-project-graph' is the project's own name as well, and the other two are ordinary words in comments.
const ALSO_ORDINARY = ['aify-project-graph', 'blast-radius', 'safe-to-delete'];
const NAMES = RETIRED_SKILLS.filter((name) => !ALSO_ORDINARY.includes(name));
const NAMED = new RegExp(`\\b(?:${NAMES.join('|')})\\b`, 'gu');

function population() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const { stdout } = spawnSync('git', ['ls-files', '-z', '--', ...PRINTS_TEXT], { cwd: ROOT, env, encoding: 'utf8' });
  return [...new Set([...SURFACES.map(repoPath), ...stdout.split('\0').filter(Boolean)])].filter((f) => f !== THE_LIST_ITSELF);
}

describe('retired skills', () => {
  it('the matcher finds each name as a command and as a path (control)', () => {
    for (const name of NAMES) {
      expect(`run /${name} first`.match(NAMED)).toEqual([name]);
      expect(`skills/${name}/SKILL.md`.match(NAMED)).toEqual([name]);
    }
    expect('call graph_dashboard, then scripts/graph-brief.mjs'.match(NAMED)).toBeNull();
  });

  it('★★★ no shipped instruction or message names one', () => {
    const files = population();
    expect(files).toEqual(expect.arrayContaining(['README.md', 'AGENTS.md', 'mcp/stdio/server.js', 'scripts/graph-brief.mjs']));
    const found = files.flatMap((f) => (readFileSync(join(ROOT, f), 'utf8').match(NAMED) ?? []).map((n) => `${f}: ${n}`));
    expect(found).toEqual([]);
  });
});
