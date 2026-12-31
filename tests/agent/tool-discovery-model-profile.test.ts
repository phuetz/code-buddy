/** tool_search must not bring back tools the model profile excludes. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolSelectionStrategy } from '../../src/agent/execution/tool-selection-strategy.js';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { getModelToolConfig } from '../../src/config/model-tools.js';

const MODEL = 'qwen3:8b';

afterEach(() => {
  vi.unstubAllEnvs();
  resetPermissionModeManager();
});

async function search(query: string, options: { model?: string; extra?: Record<string, unknown> } = {}): Promise<string[]> {
  const handler = new ToolHandler({
    checkpointManager: {} as never,
    hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
    marketplace: { executeTool: vi.fn(), getTools: () => [], getToolDefinition: () => undefined } as never,
    repairCoordinator: { isRepairEnabled: vi.fn(() => false) } as never,
    ...(options.model ? { subagentClient: { chat: vi.fn(), getCurrentModel: () => options.model } as never } : {}),
  });
  const result = await handler.executeTool({
    id: `search-${query}`, type: 'function', function: { name: 'tool_search', arguments: JSON.stringify({ query }) },
  }, options.extra);
  expect(result.success, result.error).toBe(true);
  // No match at all comes back without data.
  return (result.data as { names?: string[] } | undefined)?.names ?? [];
}

it('finds a situation from the request-scoped catalog', async () => {
  expect(await search('échéance')).toContain('remind');
});

it('tool_search follows the code_exec policy', async () => {
  expect(await search('code_exec', { model: 'grok-4' })).toContain('code_exec');
  vi.stubEnv('CODEBUDDY_CODE_EXEC_POLICY', 'off');
  expect(await search('code_exec', { model: 'grok-4' })).not.toContain('code_exec');
});

it('tool_search does not list a writer in plan mode', async () => {
  expect(await search('apply patch', { model: 'grok-4' })).toContain('apply_patch');
  getPermissionModeManager().setMode('plan');
  expect(await search('apply patch', { model: 'grok-4' })).not.toContain('apply_patch');
});

it('tool_search reads the model of the turn when the host gives no client', async () => {
  expect(await search('apply patch', { extra: { model: 'qwen3:8b' } })).not.toContain('apply_patch');
});

describe('tool discovery with a restricted model profile', () => {
  it('uses a model whose profile really excludes the probe tool', () => {
    expect(getModelToolConfig(MODEL).disabledTools).toContain('apply_patch');
  });

  it('does not add an excluded tool to the cached selection', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: true });
    const keep = { type: 'function' as const, function: { name: 'view_file', description: '', parameters: { type: 'object' as const, properties: {}, required: [] } } };
    strategy.cacheTools([keep], MODEL);
    await strategy.expandCachedTools(['apply_patch', 'git']);
    const names = strategy.getCachedTools(MODEL)!.map(tool => tool.function.name);
    expect(names).toContain('git');
    expect(names).not.toContain('apply_patch');

    strategy.cacheTools([keep], 'grok-4');
    await strategy.expandCachedTools(['apply_patch']);
    expect(strategy.getCachedTools('grok-4')!.map(tool => tool.function.name)).toContain('apply_patch');
  });

  it('does not list an excluded tool in tool_search results', async () => {
    const search = async (model: string) => {
      const handler = new ToolHandler({
        checkpointManager: {} as never,
        hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
        marketplace: { executeTool: vi.fn(), getTools: () => [], getToolDefinition: () => undefined } as never,
        repairCoordinator: { isRepairEnabled: vi.fn(() => false) } as never,
        subagentClient: { chat: vi.fn(), getCurrentModel: () => model } as never,
      });
      const result = await handler.executeTool({
        id: `search-${model}`, type: 'function', function: { name: 'tool_search', arguments: JSON.stringify({ query: 'apply patch' }) },
      });
      expect(result.success, result.error).toBe(true);
      return (result.data as { names: string[] }).names;
    };
    expect(await search('grok-4')).toContain('apply_patch');
    expect(await search(MODEL)).not.toContain('apply_patch');
  });
});
