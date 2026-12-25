import { describe, expect, it } from 'vitest';
import { SettingsSchema } from '../../src/utils/config-validation/schema.js';

describe('MCP project settings', () => {
  it('accepts existing MCP server configurations', () => {
    expect(SettingsSchema.safeParse({ mcpServers: { local: { transport: { type: 'stdio', command: '/usr/bin/true' } } } }).success).toBe(true);
  });
});
