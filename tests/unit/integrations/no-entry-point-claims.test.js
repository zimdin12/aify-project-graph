// aify-dashboard#16 criterion 1: the dashboard owns the two entry points an agent is told to reach for.
//   "start of work"                                  — the dashboard skill and dashboard_whoami
//   "before changing a file you did not write"       — dashboard_context
// No apg skill or instruction may claim either, so an agent is never told two different first moves.
//
// Read all shipped skills and the actual MCP initialization instructions and tools/list descriptions.
// The matchers catch wordings APG has used, not arbitrary paraphrases of them.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const INTEGRATIONS = fileURLToPath(new URL('../../../integrations/', import.meta.url));

const START_OF_WORK = /\bat the start of (any|every|a|each) (session|task)|\bfirst (action|call) (in|of) any session|\bbefore calling any other tool|\bat session start|\borient first\b/iu;
const PRE_CHANGE = /\b(did not|didn['’]t) write\b|\bbefore planning a (?:non-trivial )?change\b/iu;

function shippedSkills() {
  const files = [];
  for (const runtime of readdirSync(INTEGRATIONS, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    for (const container of ['skill', 'skills']) {
      const root = join(INTEGRATIONS, runtime.name, container);
      if (!existsSync(root)) continue;
      if (existsSync(join(root, 'SKILL.md'))) files.push(join(root, 'SKILL.md'));
      const references = join(root, 'references');
      if (existsSync(references)) files.push(...readdirSync(references).filter((f) => f.endsWith('.md')).map((f) => join(references, f)));
      for (const d of readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory())) {
        const file = join(root, d.name, 'SKILL.md');
        if (existsSync(file)) files.push(file);
      }
    }
  }
  return files;
}

function claimsIn(text) {
  return text.split(/\r?\n/u).flatMap((line, i) => {
    const start = line.match(START_OF_WORK)?.[0];
    const change = line.match(PRE_CHANGE)?.[0];
    return [
      ...(start ? [`${i + 1}: start-of-work: ${start}`] : []),
      ...(change ? [`${i + 1}: pre-change: ${change}`] : []),
    ];
  });
}

function readMcpRouting(profile) {
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ].map((request) => JSON.stringify(request)).join('\n') + '\n';
  const { status, stdout, stderr, error } = spawnSync(process.execPath,
    ['mcp/stdio/server.js', `--toolset=${profile}`], {
      cwd: ROOT, encoding: 'utf8', input, timeout: 10_000,
      env: { ...process.env, APG_MCP_TOOLS: '' },
    });
  if (error) throw error;
  expect(status, stderr).toBe(0);
  const responses = stdout.trim().split('\n').map((line) => JSON.parse(line));
  return {
    instructions: responses.find(({ id }) => id === 1)?.result?.instructions,
    tools: responses.find(({ id }) => id === 2)?.result?.tools,
  };
}

describe('apg claims neither dashboard entry point (aify-dashboard#16 criterion 1)', () => {
  const skills = shippedSkills();

  it('the derived population is the real shipped set', () => {
    // Four runtime trees, each with the core skill and its workflow reference (the context pull): the two that carried the claims.
    const runtimes = new Set(skills.map((f) => f.slice(INTEGRATIONS.length).split(/[\\/]/u)[0]));
    expect(runtimes.size, `runtimes found: ${[...runtimes].join(', ')}`).toBeGreaterThanOrEqual(4);
    expect(skills.filter((f) => /[\\/]skill[\\/]SKILL\.md$/u.test(f)).length).toBe(runtimes.size);
    expect(skills.filter((f) => /references[\\/]workflow\.md$/u.test(f)).length).toBe(runtimes.size);
  });

  it('the matchers recognise both claims in the wordings they replaced', () => {
    expect(claimsIn('description: Use AT THE START of any session in a repo')).toHaveLength(1);
    expect(claimsIn('## FIRST ACTION in any session')).toHaveLength(1);
    expect(claimsIn('- graph_health — run ONCE at session start; nothing else')).toHaveLength(1);
    expect(claimsIn('description: "Use before changing a file, feature or task you did not write"')).toHaveLength(1);
    expect(claimsIn('FIRST CALL of any session: check graph trust.')).toHaveLength(1);
    expect(claimsIn('Use before planning a change.')).toHaveLength(1);
    expect(claimsIn('The verb to call **before planning a non-trivial change**.')).toHaveLength(1);
    expect(claimsIn('Use when you need to know what else is attached to a file, feature or task.')).toHaveLength(0);
  });

  it('no shipped skill makes either claim', () => {
    const found = skills.flatMap((f) => claimsIn(readFileSync(f, 'utf8')).map((c) => `${f.slice(INTEGRATIONS.length)}:${c}`));
    expect(found, found.join('\n')).toEqual([]);
  });

  it.each(['default', 'lean', 'full', 'code-intel'])('MCP %s makes neither claim', (profile) => {
    const { instructions, tools } = readMcpRouting(profile);
    expect(instructions).toContain('aify-project-graph');
    expect(tools?.length, 'tools/list must expose descriptions').toBeGreaterThan(0);
    if (profile !== 'code-intel') {
      expect(tools.map(({ name }) => name)).toEqual(expect.arrayContaining(['graph_health', 'graph_consequences']));
    }
    const descriptions = tools.map(({ name, description }) => {
      expect(description?.trim(), `${name} must have a description`).toBeTruthy();
      return [name, description];
    });
    const surfaces = [['initialize.instructions', instructions], ...descriptions];
    const found = surfaces.flatMap(([name, text]) => claimsIn(text).map((claim) => `${name}:${claim}`));
    expect(found, `${profile} (${tools.length} listed tools)\n${found.join('\n')}`).toEqual([]);
  });
});
