import { expect, it } from 'vitest';
import { initializeToolRegistry } from '../../src/codebuddy/tools.js';
import { getToolRegistry } from '../../src/tools/registry.js';
import { createInteractiveToolAdapters } from '../../src/tools/registry/interactive-adapters.js';

it('exposes csv_analyze to discovery and interactive execution', () => {
  initializeToolRegistry();
  expect(getToolRegistry().getAllTools().map(tool => tool.function.name)).toContain('csv_analyze');
  const adapter = createInteractiveToolAdapters().find(tool => tool.name === 'csv_analyze');
  expect(adapter).toBeDefined();
  expect(adapter?.getSchema().parameters.required).toContain('path');
});
