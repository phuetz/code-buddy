import { afterEach, describe, expect, it, vi } from 'vitest';
import { addMCPToolsToCodeBuddyTools, getMCPManager, getDeferredMCPSchemas } from '../../src/codebuddy/tools.js';
import { initToolSearchIndex, ToolSearchTool } from '../../src/tools/tool-search.js';
import { getSlashCommandManager, resetSlashCommandManager } from '../../src/commands/slash-commands.js';
import { getEnhancedCommandHandler } from '../../src/commands/enhanced-command-handler.js';
import { mcpFixture } from '../fixtures/cache-context/mcp-tools.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); resetSlashCommandManager(); });

describe('MCP schema startup cost', () => {
  it('keeps 10 schemas eager and defers 11, with lossless hydration', async () => {
    vi.stubEnv('CODEBUDDY_MCP_DEFER_THRESHOLD', '');
    const all = mcpFixture(3);
    const tools = vi.spyOn(getMCPManager(), 'getTools').mockReturnValue(all.slice(0, 10));
    expect(addMCPToolsToCodeBuddyTools([])[0]!.function.parameters.required).toEqual(['filter_0']);
    tools.mockReturnValue(all.slice(0, 11));
    const exposed = addMCPToolsToCodeBuddyTools([]);
    expect(exposed[0]!.function.description).toContain('[Deferred]');
    expect(exposed[0]!.function.parameters.properties).toEqual({});
    expect(getDeferredMCPSchemas().get(all[0]!.name)!.function.parameters).toEqual(all[0]!.inputSchema);
    // Match getAllCodeBuddyTools: stubs DO carry an empty parameters object.
    initToolSearchIndex(exposed.map(tool => ({ name: tool.function.name, description: tool.function.description ?? '', parameters: tool.function.parameters })));
    const found = await new ToolSearchTool().execute({ query: all[0]!.name, max_results: 1 });
    expect(found.success).toBe(true);
    expect(found.output).toContain('"required":["filter_0"]');
    expect(found.output).toContain('filter_7');
  });

  it('honors an eager override and treats invalid thresholds as the default', () => {
    vi.spyOn(getMCPManager(), 'getTools').mockReturnValue(mcpFixture(3));
    vi.stubEnv('CODEBUDDY_MCP_DEFER_THRESHOLD', '30');
    expect(addMCPToolsToCodeBuddyTools([])[0]!.function.description).not.toContain('[Deferred]');
    vi.stubEnv('CODEBUDDY_MCP_DEFER_THRESHOLD', '-1');
    expect(addMCPToolsToCodeBuddyTools([])[0]!.function.description).toContain('[Deferred]');
  });

  it('shows per-server schema token estimates through the registered /mcp handler', async () => {
    const all = mcpFixture(3);
    vi.spyOn(getMCPManager(), 'getTools').mockReturnValue(all);
    vi.spyOn(getMCPManager(), 'getServers').mockReturnValue(['fixture-0', 'fixture-1', 'fixture-2']);
    const command = getSlashCommandManager().getCommand('mcp');
    expect(command?.prompt).toBe('__MCP__');
    const result = await getEnhancedCommandHandler().handleCommand(command!.prompt, [], '/mcp');
    expect(result.handled).toBe(true);
    const content = result.entry!.content;
    for (const name of ['fixture-0', 'fixture-1', 'fixture-2']) expect(content).toContain(name);
    expect(content).toMatch(/~[\d,\s]+ (?:tokens|jetons)/);
    expect(content).toContain('avant RAG');
  });
});
