// aify-dashboard#16 criterion 1: the dashboard owns the two entry points an agent is told to reach for.
//   "start of work"                                  — the dashboard skill and dashboard_whoami
//   "before changing a file you did not write"       — dashboard_context
// No apg skill or instruction may claim either, so an agent is never told two different first moves.
//
// The population is DERIVED: every SKILL.md shipped under integrations/ (all four runtime trees, every
// skill, description and body) plus the instructions block this server injects into every session. A new
// skill or runtime tree is covered the day it is added, without editing this file.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVER_INSTRUCTIONS } from '../../../mcp/stdio/server-instructions.js';

const INTEGRATIONS = fileURLToPath(new URL('../../../integrations/', import.meta.url));

// The two claims, in the wordings this repo has actually used for them.
const START_OF_WORK = /\bat the start of (any|every|a|each) (session|task)|\bfirst action in any session|\bbefore calling any other tool|\b(at|once at) session start|\borient first\b/iu;
const UNWRITTEN_FILE = /\b(did not|didn['’]t) write\b/iu;

function shippedSkills() {
  const files = [];
  for (const runtime of readdirSync(INTEGRATIONS, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    for (const container of ['skill', 'skills']) {
      const root = join(INTEGRATIONS, runtime.name, container);
      if (!existsSync(root)) continue;
      if (existsSync(join(root, 'SKILL.md'))) files.push(join(root, 'SKILL.md'));
      for (const d of readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory())) {
        const file = join(root, d.name, 'SKILL.md');
        if (existsSync(file)) files.push(file);
      }
    }
  }
  return files;
}

function claimsIn(text) {
  return text.split(/\r?\n/u).flatMap((line, i) => [
    ...(START_OF_WORK.test(line) ? [`${i + 1}: start-of-work: ${line.trim().slice(0, 120)}`] : []),
    ...(UNWRITTEN_FILE.test(line) ? [`${i + 1}: file-you-did-not-write: ${line.trim().slice(0, 120)}`] : []),
  ]);
}

describe('apg claims neither dashboard entry point (aify-dashboard#16 criterion 1)', () => {
  const skills = shippedSkills();

  it('the derived population is the real shipped set', () => {
    // Four runtime trees, each with the core skill and graph-pull-context: the two that carried the claims.
    const runtimes = new Set(skills.map((f) => f.slice(INTEGRATIONS.length).split(/[\\/]/u)[0]));
    expect(runtimes.size, `runtimes found: ${[...runtimes].join(', ')}`).toBeGreaterThanOrEqual(4);
    expect(skills.filter((f) => /[\\/]skill[\\/]SKILL\.md$/u.test(f)).length).toBe(runtimes.size);
    expect(skills.filter((f) => /graph-pull-context[\\/]SKILL\.md$/u.test(f)).length).toBe(runtimes.size);
  });

  it('the matchers recognise both claims in the wordings they replaced', () => {
    expect(claimsIn('description: Use AT THE START of any session in a repo')).toHaveLength(1);
    expect(claimsIn('## FIRST ACTION in any session')).toHaveLength(1);
    expect(claimsIn('- graph_health — run ONCE at session start; nothing else')).toHaveLength(1);
    expect(claimsIn('description: "Use before changing a file, feature or task you did not write"')).toHaveLength(1);
    expect(claimsIn('Use when you need to know what else is attached to a file, feature or task.')).toHaveLength(0);
  });

  it('no shipped skill makes either claim', () => {
    const found = skills.flatMap((f) => claimsIn(readFileSync(f, 'utf8')).map((c) => `${f.slice(INTEGRATIONS.length)}:${c}`));
    expect(found, found.join('\n')).toEqual([]);
  });

  it('the server instructions make neither claim', () => {
    expect(claimsIn(SERVER_INSTRUCTIONS)).toEqual([]);
  });
});
