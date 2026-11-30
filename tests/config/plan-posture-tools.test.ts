import { describe, expect, it } from 'vitest';

import { parsePlanPostureTools } from '../../src/config/plan-posture-tools.js';

describe('parsePlanPostureTools', () => {
  it('accepts a closed list of canonical names', () => {
    expect(
      parsePlanPostureTools({
        note: 'fixture',
        tools: ['web_search', 'git_summary'],
      })
    ).toEqual(['web_search', 'git_summary']);
  });

  it('rejects a shape that could widen or empty the list', () => {
    expect(() => parsePlanPostureTools({ tools: [] })).toThrow(/tools/);
    expect(() => parsePlanPostureTools({ tools: ['web_search', 'web_search'] })).toThrow(
      /duplicate web_search/
    );
    expect(() => parsePlanPostureTools({ tools: ['WebSearch'] })).toThrow(/tool name/);
    expect(() => parsePlanPostureTools({ tools: ['web_search'], extra: true })).toThrow(
      /Unknown plan posture field/
    );
    expect(() => parsePlanPostureTools(['web_search'])).toThrow(/root must be an object/);
    expect(() => parsePlanPostureTools({ tools: ['web_search'], note: '  ' })).toThrow(/note/);
  });
});
