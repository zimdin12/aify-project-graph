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
const NAMED = new RegExp(`\\b(?:${RETIRED_SKILLS.join('|')})\\b`, 'gu');

function population() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const { stdout } = spawnSync('git', ['ls-files', '-z', '--', ...PRINTS_TEXT], { cwd: ROOT, env, encoding: 'utf8' });
  return [...new Set([...SURFACES.map(repoPath), ...stdout.split('\0').filter(Boolean)])].filter((f) => f !== THE_LIST_ITSELF);
}

describe('retired skills', () => {
  it('the matcher finds each name as a command and as a path (control)', () => {
    for (const name of RETIRED_SKILLS) {
      expect(`run /${name} first`.match(NAMED)).toEqual([name]);
      expect(`skills/${name}/SKILL.md`.match(NAMED)).toEqual([name]);
    }
    expect('call graph_dashboard, then scripts/graph-brief.mjs'.match(NAMED)).toBeNull();
  });

  it('★★★ no shipped instruction or message names one', () => {
    const files = population();
    expect(files).toEqual(expect.arrayContaining(['README.md', 'AGENTS.md', 'mcp/stdio/server.js', 'scripts/graph-brief.mjs',
      'integrations/codex/skill/references/build.md']));
    const found = files.flatMap((f) => (readFileSync(join(ROOT, f), 'utf8').match(NAMED) ?? []).map((n) => `${f}: ${n}`));
    expect(found).toEqual([]);
  });

  it('★★★ every references/ path a message or skill gives exists in the shipped skill', () => {
    const POINTER = /references\/[\w/-]+\.md/gu;
    const pointers = population().filter((f) => /^(?:mcp|scripts|integrations\/[^/]+\/skill)\//u.test(f) || SURFACES.map(repoPath).includes(f))
      .filter((f) => !/^integrations\/[^/]+\/skills\//u.test(f))
      .flatMap((f) => (readFileSync(join(ROOT, f), 'utf8').match(POINTER) ?? []).map((p) => [f, p]));
    expect(pointers.length).toBeGreaterThan(20);
    const shipped = new Set(SURFACES.map(repoPath).filter((f) => f.startsWith('integrations/claude-code/skill/'))
      .map((f) => f.slice('integrations/claude-code/skill/'.length)));
    expect(pointers.filter(([, p]) => !shipped.has(p)).map(([f, p]) => `${f}: ${p}`)).toEqual([]);
  });
});
