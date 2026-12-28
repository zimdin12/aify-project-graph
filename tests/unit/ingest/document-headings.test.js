// ⛔ A DOCUMENT IS REACHED BY WHAT ITS AUTHOR SIGNPOSTED, NOT BY WHAT IT HAPPENS TO CONTAIN.
//
// Before this, the only searchable text for a document was its FILENAME and its title. Measured
// over ten topics this repo genuinely discusses, across 179 documents:
//
//     reachable by name|title      3
//     headings would ADD          49        ← a seventeen-fold gain
//     the lede would add          10 more
//     body-word presence         359        ⛔ NOT A TARGET
//
// ⚠ THE 359 IS THE TRAP. Ninety-six documents contain the word "overlay"; returning all of them
// for the query "overlay" is catastrophic precision. Word-containment-as-aboutness is exactly the
// error that produced the legacy `mentions` extractor and its 2,533 unverifiable edges — and I
// computed "99.4% of documents unreachable" from that population before catching that it is a
// capability statement and not a defect rate.
//
// ⇒ ADJACENT, NOT AMBIENT. A heading is a structural claim the author made about a section; a
// mention is a coincidence of vocabulary. This is the same property that separated the doc→symbol
// rules which survived held-out grading from the one deleted at 0.9311.
import { describe, it, expect } from 'vitest';
import { extractHeadings } from '../../../mcp/stdio/ingest/sweep.js';

describe('extractHeadings reads the structure, not the prose', () => {
  it('★★★ every ATX level is a heading', () => {
    const { headings } = extractHeadings('# One\n\ntext\n\n### Three\n\n###### Six\n');
    expect(headings).toEqual(['One', 'Three', 'Six']);
  });

  it('★★★⛔ a `#` INSIDE A FENCE is a comment, not a heading', () => {
    // ⛔ Every shell and Python block in this repo's docs starts lines with `#`. Without fence
    // tracking the index fills with "!/usr/bin/env node" and "TODO: fix this", and a topic index
    // made of code comments is worse than none — it looks like coverage.
    const { headings } = extractHeadings([
      '# Real Heading',
      '```bash',
      '# not a heading, a shell comment',
      '## also not one',
      '```',
      '## Second Real Heading',
    ].join('\n'));
    expect(headings).toEqual(['Real Heading', 'Second Real Heading']);
  });

  it('★★★ tilde fences count too, and an unclosed fence does not swallow the file', () => {
    expect(extractHeadings('~~~\n# hidden\n~~~\n# shown\n').headings).toEqual(['shown']);
    // An unclosed fence legitimately hides the rest — that is what the markup says. Pinned so the
    // behaviour is a decision rather than an accident.
    expect(extractHeadings('```\n# hidden\n# also hidden\n').headings).toEqual([]);
  });

  it('★★★ NEGATIVE CONTROL: prose containing # is not a heading', () => {
    // ⛔ Without this the extractor is satisfied by one that matches any line with a hash — which
    // would pull in every issue reference and every colour literal in the corpus.
    expect(extractHeadings('See issue #42 for details.\n').headings).toEqual([]);
    expect(extractHeadings('#nospace\n').headings, 'ATX requires a space').toEqual([]);
  });

  it('★★★⛔ THE FOURTH SPACE IS THE BOUNDARY — 0-3 is a heading, 4 is a code block', () => {
    // ⛔ CommonMark: an ATX heading may be indented 0–3 spaces; at 4 the line is an indented CODE
    // BLOCK. That is not pedantry, it is the difference between a heading inside a list item and a
    // shell comment inside a code sample — and code samples are full of `# do the thing`.
    //
    // ⚠ MY FIRST VERSION ANCHORED AT COLUMN 0 and this test asserted the spec, so the test failed
    // against code that was merely stricter rather than wrong. I changed the CODE, because
    // column-0-only lost real headings for no precision gain — but the direction of that decision
    // deserved a moment: the reflex is to relax the test to whatever the code does.
    expect(extractHeadings('   # three spaces\n').headings, '3 spaces is still a heading')
      .toEqual(['three spaces']);
    expect(extractHeadings('    # four spaces\n').headings, '4 spaces is code, not a heading')
      .toEqual([]);
  });

  it('★★★ closing-hash style is stripped', () => {
    expect(extractHeadings('## Title ##\n').headings).toEqual(['Title']);
  });

  it('★★★⛔ the character cap DISCLOSES, it does not truncate silently', () => {
    // ⛔ A cap that reports nothing is the defect this repo has now fixed four times. The flag
    // travels with the value so a reader can tell a short document from a clipped one.
    const many = Array.from({ length: 500 }, (_, i) => `## Heading number ${i} with padding text`).join('\n');
    const { headings, truncated } = extractHeadings(many);
    expect(truncated, 'the cap fired').toBe(true);
    expect(headings.length, 'and it kept a real prefix rather than giving up').toBeGreaterThan(10);
    expect(headings.length).toBeLessThan(500);

    // NEGATIVE CONTROL: an ordinary document is NOT flagged. Without this, `truncated: true`
    // could be hardcoded and the assertion above would still pass.
    expect(extractHeadings('# A\n## B\n').truncated).toBe(false);
  });
});

describe('the extractor output shape and EXTRACTOR_VERSION move together', () => {
  it('★★★⛔ a change to what a Document node carries requires a version bump', async () => {
    const { extractDocumentMeta } = await import('../../../mcp/stdio/ingest/sweep.js');
    const { EXTRACTOR_VERSION } = await import('../../../mcp/stdio/freshness/orchestrator.js');
    const shape = Object.keys(
      extractDocumentMeta('# Title\nsecond line\n\n## A heading\n', 'docs/x.md'),
    ).sort().join(',');
    expect({ shape, version: EXTRACTOR_VERSION },
      'If `shape` changed, deployed graphs will NOT re-extract and the change is inert on every '
      + 'existing repository. Bump EXTRACTOR_VERSION in freshness/orchestrator.js and update this '
      + 'expectation in the same edit — that is the whole point of pinning them together.')
      // 0.5.0 — code symbol SITE identity (M1a step A). The Document shape is UNCHANGED; the
      // version moved because every code-symbol id changed and deployed graphs must re-extract.
      // The guard firing on a version bump with no shape change is the cheap direction of its
      // asymmetry, and updating the pin here is the guard working, not being worked around.
      // 0.6.0 — module-level calls become CALLS from the File node in every language. Document
      // shape unchanged again; the version moved so unchanged code files re-extract.
      // 0.7.0 — Rust extraction (#22). Document shape unchanged; Rust files must re-extract.
      // 0.8.0 — C++ constructor declarations and declaration/definition calls (#25, #26). Document shape unchanged.
      // 0.9.0: File nodes carry parse coverage. Document shape unchanged.
      .toEqual({ shape: 'headings,summary,title', version: '0.9.0' });
  });

  it('★★★ POSITIVE CONTROL: the shape really does move when a field appears', async () => {
    // ⛔ Without this the assertion above passes against a `shape` that is a constant string —
    // which would be a guard that cannot detect the thing it guards.
    const { extractDocumentMeta } = await import('../../../mcp/stdio/ingest/sweep.js');
    // ⚠ THE NO-HEADINGS DOCUMENT MUST NOT START WITH `#`. My first version used '# T\nx\n' and the
    // control failed — because an H1 title IS a heading, so that document has one. The fixture, not
    // the code, was wrong. A document with no ATX heading anywhere is the only way to observe the
    // key being absent.
    const withHeadings = Object.keys(extractDocumentMeta('# T\nx\n\n## H\n', 'a.md')).sort().join(',');
    const noHeadings = Object.keys(extractDocumentMeta('Plain prose title\nsecond line\n', 'a.md')).sort().join(',');
    expect(withHeadings).toBe('headings,summary,title');
    expect(noHeadings, 'a document with no headings carries no headings key').toBe('summary,title');
    expect(withHeadings).not.toBe(noHeadings);
  });
});

// ⛔ A ZERO MUST NAME THE POPULATION IT SEARCHED, OR IT READS AS A CLAIM ABOUT THE REPOSITORY.
//
// the field test, field-testing the heading index on their own corpus: `denoiser` returned
//
//     NO RESULTS for "denoiser". Ruled out: the index is fresh.
//
// with ELEVEN documents discussing denoisers sitting in that corpus. `git grep` finds all eleven.
//
// ⛔⛔ "Ruled out: the index is fresh" MADE THE FALSE NEGATIVE MORE CONFIDENT. It answers "is this
// stale?", which was not the reason for the zero, and by eliminating the one cause it can see it
// implies the remaining explanation is that the topic is not here. Their words: a three-state
// instrument reporting two states — PRESENT and ABSENT, with NOT-SIGNPOSTED collapsed into ABSENT.
// `git grep` returning noise never does that, because noise is visibly noise and a confident zero
// is not.
//
// ⚠ Of four topics genuinely present in their corpus, the tool found ONE — their documents are
// audits and session logs whose headings are dates and role names rather than subjects. The recall
// floor is real and disclosed. The MESSAGE was the defect.
