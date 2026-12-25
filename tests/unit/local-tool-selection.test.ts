import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyToolFilter, filterToolNames, resetToolFilter, setToolFilter } from '../../src/utils/tool-filter.js';
import type { CodeBuddyTool } from '../../src/codebuddy/client.js';

const tools: CodeBuddyTool[] = ['view_file', 'bash', 'search'].map(name => ({
  type: 'function',
  function: { name, description: '', parameters: { type: 'object', properties: {}, required: [] } },
}));

afterEach(() => { resetToolFilter(); vi.unstubAllEnvs(); });

describe('explicit local tool selection', () => {
  it('preserves the original array and order when absent', () => {
    vi.stubEnv('CODEBUDDY_LOCAL_TOOLS', undefined);
    expect(applyToolFilter(tools)).toBe(tools);
    expect(filterToolNames(['view_file', 'bash', 'search'])).toEqual(['view_file', 'bash', 'search']);
  });

  it('filters both schemas and prompt names when explicitly enabled', () => {
    vi.stubEnv('CODEBUDDY_LOCAL_TOOLS', 'view_file,search');
    expect(applyToolFilter(tools).map(tool => tool.function.name)).toEqual(['view_file', 'search']);
    expect(filterToolNames(['view_file', 'bash', 'search'])).toEqual(['view_file', 'search']);
  });

  it('intersects with an existing allowlist and preserves explicit bans', () => {
    setToolFilter({ enabledPatterns: ['bash', 'view_file'], disabledPatterns: ['bash'] });
    vi.stubEnv('CODEBUDDY_LOCAL_TOOLS', 'bash,search');
    expect(applyToolFilter(tools)).toEqual([]);
    expect(filterToolNames(['view_file', 'bash', 'search'])).toEqual([]);
  });
});
