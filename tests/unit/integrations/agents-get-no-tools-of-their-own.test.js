// Agents ask the dashboard (issue 8). So nothing in this repository may hand them a tool or a skill of its own again: no
// skill, no plugin manifest, no server entry, and no document that tells somebody to register one.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DOCUMENTS, ROOT, repoPath } from '../../helpers/instruction-surfaces.js';

const HANDS_OVER = /(?:^|\/)(?:SKILL\.md|\.mcp\.json|marketplace\.json)$|(?:^|\/)\.(?:claude|codex)-plugin\//u;
const REGISTERS = /\b(?:claude|codex|hermes) mcp add\b/u;

describe('agents get no tools of their own', () => {
  it('the matchers find what was there before (control)', () => {
    for (const path of ['.mcp.json', '.claude-plugin/plugin.json', '.agents/plugins/marketplace.json', 'integrations/codex/skill/SKILL.md']) expect(path).toMatch(HANDS_OVER);
    expect('claude mcp add aify-project-graph --scope user').toMatch(REGISTERS);
    expect('claude mcp remove --scope user aify-project-graph').not.toMatch(REGISTERS);
  });

  it('★★★ no tracked file is a skill, a plugin manifest or a server entry', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
    expect(tracked).toContain('install.md');
    expect(tracked.filter((path) => HANDS_OVER.test(path))).toEqual([]);
  });

  it('★★★ no document tells somebody to register the server', () => {
    expect(DOCUMENTS.filter((f) => REGISTERS.test(readFileSync(f, 'utf8'))).map(repoPath)).toEqual([]);
  });
});
