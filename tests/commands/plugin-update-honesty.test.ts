import { describe, expect, it, vi } from 'vitest';

const update = vi.fn().mockResolvedValue({ name: 'Example', version: '2' });
vi.mock('../../src/plugins/marketplace.js', () => ({
  getPluginMarketplace: () => ({ update, formatStatus: () => 'status' }),
}));
vi.mock('../../src/plugins/plugin-manager.js', () => ({
  getPluginManager: () => ({ getAllPlugins: () => [] }),
}));
import { handlePlugins } from '../../src/commands/handlers/plugin-handlers.js';

describe('/plugins update', () => {
  it('reports that update is unavailable instead of showing status', async () => {
    const result = await handlePlugins(['update', 'example']);
    expect(result.entry?.content).toMatch(/update.*unavailable/i);
    expect(result.failed).toBe(true);
    expect(update).not.toHaveBeenCalled();
  });
});
