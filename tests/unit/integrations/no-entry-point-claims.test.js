// aify-dashboard#16 criterion 1: the dashboard owns the two entry points an agent is told to reach for.
//   "start of work"                                  — the dashboard skill and dashboard_whoami
//   "before changing a file you did not write"       — dashboard_context
// No apg instruction may claim either, so an agent is never told two different first moves.
//
// The matchers catch wordings APG has used, not arbitrary paraphrases of them.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { DOCUMENTS, repoPath } from '../../helpers/instruction-surfaces.js';

const START_OF_WORK = /\bat the start of (any|every|a|each) (session|task)|\bfirst (action|call) (in|of) any session|\bbefore calling any other tool|\bat session start|\borient first\b/iu;
const PRE_CHANGE = /\b(did not|didn['’]t) write\b|\bbefore planning a (?:non-trivial )?change\b/iu;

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

describe('apg claims neither dashboard entry point (aify-dashboard#16 criterion 1)', () => {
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

  it('no document makes either claim', () => {
    const found = DOCUMENTS.flatMap((f) => claimsIn(readFileSync(f, 'utf8')).map((c) => `${repoPath(f)}:${c}`));
    expect(found, found.join('\n')).toEqual([]);
  });
});
