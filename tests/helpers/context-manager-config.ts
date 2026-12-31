import { vi } from 'vitest';

const { createContextManager } = await vi.importActual<typeof import('../../src/context/context-manager-v2.js')>(
  '../../src/context/context-manager-v2.js',
);

/** Keep the real window calculations even in suites that stub conversation I/O. */
export function mockContextConfig(model: string, maxTokens?: number, baseURL?: string) {
  const manager = createContextManager(model, maxTokens, undefined, baseURL);
  return {
    getConfig: vi.fn(manager.getConfig.bind(manager)),
    updateConfig: vi.fn(manager.updateConfig.bind(manager)),
  };
}
