// The C++ reader blanks comments and strings before it looks for calls, and keeps every offset and line.
import { describe, expect, it } from 'vitest';
import { blankCommentsAndStrings } from '../../../mcp/stdio/query/dynamic-boundaries.js';

describe('blankCommentsAndStrings', () => {
  it('blanks comment + string contents but preserves offsets/quotes/newlines', () => {
    const src = 'a(); // x[y](z)\nconst s = "p[q](r)";\n';
    const out = blankCommentsAndStrings(src, 'javascript');
    expect(out.length).toBe(src.length);             // offsets preserved
    expect(out.split('\n').length).toBe(src.split('\n').length); // newlines preserved
    expect(out).not.toContain('x[y](z)');            // comment blanked
    expect(out).not.toContain('p[q](r)');            // string contents blanked
    expect(out).toContain('"');                       // quotes kept
  });
});
