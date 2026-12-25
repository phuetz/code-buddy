/**
 * Cancelling a turn reaches MCP servers (notifications/cancelled) and plugins,
 * and never starts an action whose approval outlasted the turn.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { getMCPManager } from '../../src/codebuddy/tools.js';
import { MCPManager } from '../../src/mcp/client.js';
import { PluginMarketplace } from '../../src/plugins/marketplace.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

const TOOL = 'mcp__slow__wait';
let closeServer: () => Promise<void>;
let serverSignal: AbortSignal | undefined;

/** Connect a real SDK server whose only tool ends when its request is cancelled. */
async function connectSlowServer(manager: MCPManager): Promise<void> {
  const server = new McpServer({ name: 'slow', version: '1.0.0' });
  server.tool('wait', 'waits until cancelled', async (extra) => {
    serverSignal = extra.signal;
    await new Promise<void>(resolve => extra.signal.addEventListener('abort', () => resolve(), { once: true }));
    return { content: [{ type: 'text', text: 'stopped' }] };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const internals = manager as unknown as { clients: Map<string, Client>; tools: Map<string, unknown> };
  internals.clients.set('slow', client);
  internals.tools.set(TOOL, { name: TOOL, serverName: 'slow', description: '', inputSchema: {} });
  closeServer = async () => {
    internals.clients.delete('slow');
    internals.tools.delete(TOOL);
    await client.close();
    await server.close();
  };
}

function makeHandler(marketplace: unknown, beforeToolCall = vi.fn().mockResolvedValue([])): ToolHandler {
  return new ToolHandler({
    checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never,
    hooksManager: { executeHooks: beforeToolCall } as never,
    marketplace: marketplace as never,
    repairCoordinator: { isRepairEnabled: vi.fn(() => false) } as never,
  });
}

const call = (name: string) => ({ id: `call-${name}`, type: 'function' as const, function: { name, arguments: '{}' } });

beforeEach(async () => {
  serverSignal = undefined;
  (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
  // External tools always ask: answer yes for the user.
  vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
  await connectSlowServer(getMCPManager());
});

afterEach(async () => {
  await closeServer();
  (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
});

describe('cancellation of external tools', () => {
  it('tells the MCP server that the call is cancelled', async () => {
    const controller = new AbortController();
    const pending = makeHandler({}).executeTool(call(TOOL), { abortSignal: controller.signal });
    await vi.waitFor(() => expect(serverSignal).toBeDefined());
    controller.abort();
    await expect(pending).resolves.toMatchObject({ success: false });
    await vi.waitFor(() => expect(serverSignal!.aborted).toBe(true));
  });

  it('hands the signal to a marketplace plugin tool', async () => {
    const marketplace = new PluginMarketplace({ autoUpdate: false });
    let received: AbortSignal | undefined;
    (marketplace as unknown as { tools: Map<string, unknown> }).tools.set('slow', {
      pluginId: 'p',
      tool: { description: '', parameters: {}, execute: async (_params: unknown, context?: { signal?: AbortSignal }) => { received = context?.signal; return 'ok'; } },
    });
    const controller = new AbortController();
    await makeHandler(marketplace).executeTool(call('plugin__slow'), { abortSignal: controller.signal });
    expect(received).toBe(controller.signal);
  });

  it('does not start an action when the turn is cancelled before dispatch', async () => {
    const controller = new AbortController();
    const executeTool = vi.fn().mockResolvedValue('ok');
    const hook = vi.fn(async () => { controller.abort(); return []; });
    const result = await makeHandler({ executeTool }, hook).executeTool(call('plugin__slow'), { abortSignal: controller.signal });
    expect(executeTool).not.toHaveBeenCalled();
    expect(result.error).toMatch(/was not executed: the turn was cancelled/);
  });

  it('does not write a document when the turn is cancelled before dispatch', async () => {
    const controller = new AbortController();
    const hook = vi.fn(async () => { controller.abort(); return []; });
    const args = JSON.stringify({ type: 'docx', title: 'T', content: 'x', outputPath: 'tmp/jamais-ecrit.docx' });
    const stream = makeHandler({}, hook).executeToolStreaming(
      { id: 'doc', type: 'function', function: { name: 'generate_document', arguments: args } },
      { abortSignal: controller.signal },
    );
    let step = await stream.next();
    while (!step.done) step = await stream.next();
    expect(step.value.error).toMatch(/was not executed: the turn was cancelled/);
  });
});
