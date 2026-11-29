import { describe, expect, it } from 'vitest';

import { getModelToolConfig, resetModelToolConfigData } from '../../src/config/model-tools.js';

describe('deepseek-chat tool calls', () => {
  it('enables tools and 128K context for deepseek-chat while leaving the deepseek* catch-all at 32K without tools', () => {
    resetModelToolConfigData();
    expect(getModelToolConfig('deepseek-chat').supportsToolCalls).toBe(true);
    expect(getModelToolConfig('deepseek/deepseek-chat').supportsToolCalls).toBe(true);
    expect(getModelToolConfig('openrouter/deepseek/deepseek-chat').supportsToolCalls).toBe(true);
    expect(getModelToolConfig('deepseek-chat').contextWindow).toBe(131072);
    expect(getModelToolConfig('deepseek-r1:7b').supportsToolCalls).toBe(false);
    expect(getModelToolConfig('deepseek-r1:7b').contextWindow).toBe(32768);
  });
});
