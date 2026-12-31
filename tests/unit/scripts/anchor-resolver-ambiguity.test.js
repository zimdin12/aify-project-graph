// ⛔⛔ AN ANCHOR THAT NAMES TWO SYMBOLS IS REFUSED WITH BOTH, AND PRESENCE CAN BE ASKED OF A COMMIT.
//
// 1. AMBIGUITY. The resolver took the FIRST symbol whose label or qualified name matched. Two methods called `run`
//    in two classes of one file are two symbols, and an anchor naming `run` was stamped, swept and reconfirmed
//    against whichever the extractor emitted first, with nothing saying a choice had been made. The dashboard's
//    resolve call (DESIGN-GRAPHS.md:216) attaches the candidates to the node as a fix hint, and asked for exactly
//    this case: "taking the first match silently is exactly the case the hint exists for". So an ambiguous anchor
//    is now refused as `unwatched: ambiguous_anchor`, and the candidates travel BESIDE the row, not in it, so a
//    sweep posts only fields the service already reads.
//
// 2. PRESENCE AT A COMMIT. `gone` was decided by listing the working tree. Queued calls read the commit (`git show
//    <head>:<path>`, amendment 2), so the tree is the wrong place to ask. Presence is now an injectable instrument;
//    the listing stays the default, so a sweep is unchanged.
import { describe, it, expect } from 'vitest';
import { resolveAnchor } from '../../../scripts/lib/anchor-resolver.mjs';

const COMPLETE = Object.freeze({ parseHadError: false, depthCapFired: false, depthCap: 80 });

const fn = (label, qname, line) => ({ type: 'Function', label, start_line: line, structural_fp: `S-${qname}`, dependency_fp: `D-${qname}`, extra: { qname } });
const deps = (symbols, over = {}) => ({
  languageOf: (rel) => { if (rel.endsWith('.js')) return { name: 'javascript' }; throw new Error('none'); },
  isDocument: () => false,
  isPresent: () => true,
  readSource: () => 'source',
  extract: () => ({ nodes: [{ type: 'File', label: 'two.js' }, ...symbols], coverage: COMPLETE }),
  fileFingerprint: () => 'FILE-FP',
  docReferences: () => [],
  ...over,
});
const TWO_RUNS = [fn('run', 'A.run', 1), fn('run', 'B.run', 2)];
const resolve = (name, symbols, over) => resolveAnchor({
  deps: deps(symbols, over), item: { watchId: 'w', anchor: { path: 'src/two.js', name, kind: 'symbol' }, stamp: null },
});

describe('an anchor that names more than one symbol', () => {
  it('★★★ is refused as ambiguous_anchor, with every candidate beside the row', () => {
    const out = resolve('run', TWO_RUNS);
    expect(out.kind).toBe('unwatched');
    expect(out.row.reasonCode).toBe('ambiguous_anchor');
    expect(out.candidates).toEqual([
      { name: 'run', qname: 'A.run', line: 1 },
      { name: 'run', qname: 'B.run', line: 2 },
    ]);
  });

  it('★★★ a class and its own constructors are one name, which means the class', () => {
    const cls = (qname, line) => ({ ...fn('Buffer', qname, line), type: 'Class' });
    const constructors = [fn('Buffer', 'app.Buffer.Buffer', 2), fn('Buffer', 'app.Buffer.Buffer', 3)];
    const alone = resolve('Buffer', [cls('app.Buffer', 1)]);
    expect(resolve('Buffer', [cls('app.Buffer', 1), ...constructors]), 'the same answer as without constructors').toEqual(alone);
    expect(alone.row.status).toBe('restamp');
    for (const [what, symbols] of Object.entries({
      'a function of that name beside it': [cls('app.Buffer', 1), fn('Buffer', 'app.Buffer.Buffer', 2), fn('Buffer', 'other.Buffer', 9)],
      'two classes': [cls('app.Buffer', 1), cls('other.Buffer', 5), fn('Buffer', 'app.Buffer.Buffer', 2)],
      'constructors without their class': constructors,
    })) expect(resolve('Buffer', symbols).row.reasonCode, what).toBe('ambiguous_anchor');
  });

  it('★★★ the posted row carries only what the service reads; the candidates are not in it', () => {
    expect(Object.keys(resolve('run', TWO_RUNS).row).sort()).toEqual(['reason', 'reasonCode', 'watchId']);
  });

  it('★★★ CONTROL: the qualified name picks one, and a lone label still resolves', () => {
    // Without these, a resolver that refused every symbol anchor would pass the two tests above.
    const byQname = resolve('B.run', TWO_RUNS);
    expect(byQname.kind).toBe('result');
    expect(byQname.row.status).toBe('restamp');
    const lone = resolve('run', [fn('run', 'A.run', 1)]);
    expect(lone.kind).toBe('result');
  });
});

describe('presence is whatever the reader says', () => {
  it('★★★ an absent path is gone, and the evidence names where it looked', () => {
    const out = resolve('run', TWO_RUNS, { isPresent: () => false, where: 'commit abc123' });
    expect(out.kind).toBe('result');
    expect(out.row.status).toBe('gone');
    expect(out.row.evidence).toContain('commit abc123');
  });

  it('★★★ CONTROL: the same symbol in a present path is not gone', () => {
    expect(resolve('B.run', TWO_RUNS, { where: 'commit abc123' }).row.status).toBe('restamp');
  });
});
