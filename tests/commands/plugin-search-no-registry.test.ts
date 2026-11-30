import { describe, expect, it, vi } from 'vitest';

const search = vi.fn().mockResolvedValue([]);
vi.mock('../../src/plugins/marketplace.js', () => ({
  noRegistryConfiguredMessage: () => 'No remote plugin registry is configured. Set CODEBUDDY_PLUGIN_REGISTRY_URL.',
  getPluginMarketplace: () => ({ search, isRegistryConfigured: () => false }),
}));
vi.mock('../../src/plugins/plugin-manager.js', () => ({ getPluginManager: () => ({}) }));
import { handlePlugins } from '../../src/commands/handlers/plugin-handlers.js';

describe('/plugins search without a registry', () => {
  it('fails and names the variable instead of reporting an empty search', async () => {
    const result = await handlePlugins(['search', 'git']);
    expect(result.failed).toBe(true);
    expect(result.entry?.content).toMatch(/CODEBUDDY_PLUGIN_REGISTRY_URL/);
    expect(result.entry?.content).not.toMatch(/No plugins found/);
    expect(search).not.toHaveBeenCalled();
  });
});
