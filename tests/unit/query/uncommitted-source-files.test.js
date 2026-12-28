// Which files that are not committed yet could hold what the graph does not know. A git status that failed gives null, never
// an empty list, which would say that there are none.
import { expect, it } from 'vitest';
import { uncommittedSourceFiles } from '../../../mcp/stdio/query/verbs/read_freshness.js';
import { WorktreeState } from '../../../mcp/stdio/freshness/worktree-state.js';

it('⛔ says null for a tree nobody could read, and lists source files only', () => {
  const unobserved = new WorktreeState({ head: 'abc123', entries: null, entriesError: 'index.lock' });
  expect(uncommittedSourceFiles(unobserved),
    'a failed git status must not be reported as a measured empty tree').toBe(null);

  // ⛔ POSITIVE CONTROL, same call: an OBSERVED tree returns a real (possibly empty) list, so the
  // assertion above cannot be satisfied by a function that returns null unconditionally.
  const observedClean = new WorktreeState({ head: 'abc123', entries: [], entriesError: null });
  expect(uncommittedSourceFiles(observedClean),
    'a measured clean tree is an empty list, NOT null').toEqual([]);

  const observedDirty = new WorktreeState({
    head: 'abc123',
    entries: [{ path: 'src/live.js', untracked: true }, { path: 'notes.md', untracked: true }],
    entriesError: null,
  });
  expect(uncommittedSourceFiles(observedDirty), 'and it discriminates by language config')
    .toEqual([{ path: 'src/live.js', why: 'untracked' }]);
});
