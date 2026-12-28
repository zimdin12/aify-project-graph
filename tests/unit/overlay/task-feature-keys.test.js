// People write the link from a task to its feature under several keys. A key that is not read counts the task as unlinked,
// and nothing says so.
import { describe, it, expect } from 'vitest';
import { taskFeatureRefs } from '../../../mcp/stdio/overlay/quality.js';

describe('task→feature link schema', () => {
  it('reads the singular `feature` key that silently produced zero links', () => {
    expect(taskFeatureRefs({ id: 'T-1', feature: 'auth' })).toEqual(['auth']);
  });

  it('still prefers canonical `features` when both are present', () => {
    expect(taskFeatureRefs({ id: 'T-2', features: ['billing'], feature: 'auth' }))
      .toEqual(['billing']);
  });

  it('accepts feature_ids / feature_id and related_features', () => {
    expect(taskFeatureRefs({ feature_ids: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(taskFeatureRefs({ feature_id: 'c' })).toEqual(['c']);
    expect(taskFeatureRefs({ related_features: ['d'] })).toEqual(['d']);
  });
});
