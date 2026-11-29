import { describe, expect, it, vi } from 'vitest';
vi.mock('../../src/plugins/marketplace.js', () => ({
  getPluginMarketplace: () => ({ install: vi.fn().mockResolvedValue({ name: 'Example', version: '1' }) }),
}));
vi.mock('../../src/plugins/plugin-manager.js', () => ({ getPluginManager: () => ({}) }));
import { handlePlugins } from '../../src/commands/handlers/plugin-handlers.js';

describe('/plugins install', () => {
  it('discloses the placeholder module instead of implying real plugin code was installed', async () => {
    const result = await handlePlugins(['install', 'example']);
    expect(result.entry?.content).toMatch(/placeholder/i);
    expect(result.entry?.content).toMatch(/not.*plugin code/i);
  });
});
