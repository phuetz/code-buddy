import { describe, expect, it } from 'vitest';
import { capCompactToolList, HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE } from '../../src/config/headless-local-prompt.js';

const schemas = (names: string[]) => names.map(name => ({ function: { name } }));

describe('compact local editing and tool discovery', () => {
  it('always selects the editor, including without a dev-loop test lock', () => {
    expect(HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE).toContain('str_replace_editor');
    const tools = schemas(['view_file', 'bash', 'search', 'tool_search', 'restore_context',
      'create_file', 'find_files', 'web_search', 'str_replace_editor']);
    expect(capCompactToolList(tools).map(t => t.function.name)).toContain('str_replace_editor');
  });

  it('keeps every explicitly discovered schema, even if the core plus discoveries exceed eight', () => {
    const core = ['view_file', 'bash', 'search', 'tool_search', 'str_replace_editor', 'restore_context'];
    const discovered = ['write_file', 'patch', 'multi_edit', 'image_edit'];
    const result = capCompactToolList(schemas([...core, 'unrelated', ...discovered]), 8, [], discovered);
    expect(result.map(t => t.function.name)).toEqual([...core, ...discovered]);
    expect(result.map(t => t.function.name)).not.toContain('unrelated');
  });

  it.each([0, 1, 3])('reserves ordinary fill slots for %i discoveries when the core is absent', (count) => {
    const names = Array.from({ length: 20 }, (_, i) => `t${i}`);
    const discovered = ['t15', 't16', 't17'].slice(0, count);
    const selected = capCompactToolList(schemas(names), 8, [], discovered).map(t => t.function.name);
    expect(selected).toEqual([...names.slice(0, 8 - count), ...discovered]);
  });
});
