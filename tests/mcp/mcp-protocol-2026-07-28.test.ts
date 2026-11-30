import { afterEach, describe, expect, it } from 'vitest';
import http, { type IncomingMessage, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { MCPManager } from '../../src/mcp/client.js';
import { MCPClient } from '../../src/mcp/mcp-client.js';

type JsonRpcRequest = {
  jsonrpc: '2.0';
  id?: string | number;
  method?: string;
  params?: {
    protocolVersion?: string;
    name?: string;
    arguments?: Record<string, unknown>;
  };
};

async function readJson(req: IncomingMessage): Promise<JsonRpcRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as JsonRpcRequest;
}

function sendJson(res: ServerResponse, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(200, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function startMcp20260728Fixture(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
  calls: Array<{ method: string; protocolVersion?: string; headerProtocolVersion?: string }>;
}> {
  const calls: Array<{ method: string; protocolVersion?: string; headerProtocolVersion?: string }> = [];

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404);
      res.end();
      return;
    }

    const rpc = await readJson(req);
    const headerProtocolVersion =
      typeof req.headers['mcp-protocol-version'] === 'string'
        ? req.headers['mcp-protocol-version']
        : undefined;
    calls.push({
      method: rpc.method ?? 'unknown',
      protocolVersion: rpc.params?.protocolVersion,
      headerProtocolVersion,
    });

    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }

    if (rpc.method === 'initialize') {
      sendJson(
        res,
        {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: '2026-07-28',
            capabilities: {
              tools: { listChanged: true },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: {
              name: 'mcp-2026-07-28-fixture',
              version: '1.0.0',
            },
          },
        },
        { 'mcp-session-id': 'session-2026-07-28' }
      );
      return;
    }

    if (rpc.method === 'tools/list') {
      sendJson(res, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: [
            {
              name: 'probe_revision',
              description: 'Return negotiated MCP server revision details.',
              inputSchema: {
                type: 'object',
                properties: {
                  ping: { type: 'string' },
                },
                required: ['ping'],
              },
            },
          ],
        },
      });
      return;
    }

    if (rpc.method === 'tools/call') {
      const args = rpc.params?.arguments ?? {};
      sendJson(res, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          content: [
            {
              type: 'text',
              text: `REV_2026_07_28_ACK:${String(args.ping ?? '')}:HDR=${headerProtocolVersion ?? 'none'}`,
            },
          ],
        },
      });
      return;
    }

    sendJson(res, {
      jsonrpc: '2.0',
      id: rpc.id,
      error: { code: -32601, message: `Unknown method ${rpc.method}` },
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

describe('MCP interoperability with server announcing protocolVersion 2026-07-28', () => {
  let manager: MCPManager | null = null;
  let stdioClient: MCPClient | null = null;
  let fixture: Awaited<ReturnType<typeof startMcp20260728Fixture>> | null = null;

  afterEach(async () => {
    await manager?.dispose();
    manager = null;
    await stdioClient?.dispose();
    stdioClient = null;
    await fixture?.close();
    fixture = null;
  });

  it('connects, discovers tools, and invokes tools via MCPManager (Streamable HTTP) when server announces 2026-07-28', async () => {
    fixture = await startMcp20260728Fixture();
    manager = new MCPManager();

    await manager.addServer({
      name: 'rev20260728',
      transport: {
        type: 'streamable_http',
        url: `${fixture.baseUrl}/mcp`,
      },
    });

    expect(manager.getServerStatus('rev20260728')).toBe('connected');
    expect(fixture.calls.map((c) => c.method)).toEqual(
      expect.arrayContaining(['initialize', 'notifications/initialized', 'tools/list'])
    );

    const tools = manager.getTools();
    expect(tools.map((t) => t.name)).toContain('mcp__rev20260728__probe_revision');

    const callResult = await manager.callTool('mcp__rev20260728__probe_revision', {
      ping: 'hello-interop',
    });
    expect(callResult.content).toEqual([
      { type: 'text', text: 'REV_2026_07_28_ACK:hello-interop:HDR=2026-07-28' },
    ]);
  });

  it('connects and invokes tools via legacy stdio MCPClient when server announces 2026-07-28', async () => {
    const inlineStdioServer = [
      'const readline = require("readline");',
      'const rl = readline.createInterface({ input: process.stdin, terminal: false });',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2026-07-28", capabilities: { tools: {} }, serverInfo: { name: "stdio-2026-07-28", version: "1.0.0" } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "stdio_probe", description: "stdio 2026-07-28 tool", inputSchema: { type: "object" } }] } }) + "\\n");',
      '  } else if (msg.method === "tools/call") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "STDIO_2026_07_28_OK:" + (msg.params?.arguments?.val || "") }] } }) + "\\n");',
      '  }',
      '});',
    ].join('\n');

    stdioClient = new MCPClient();
    await stdioClient.connect({
      name: 'stdio-rev20260728',
      command: process.execPath,
      args: ['-e', inlineStdioServer],
    });

    expect(stdioClient.isConnected('stdio-rev20260728')).toBe(true);
    const allTools = await stdioClient.getAllTools();
    expect(allTools.get('stdio-rev20260728')?.map((t) => t.name)).toContain('stdio_probe');

    const result = await stdioClient.callTool('stdio-rev20260728', 'stdio_probe', { val: '42' });
    expect(result).toEqual({
      content: [{ type: 'text', text: 'STDIO_2026_07_28_OK:42' }],
    });
  });
});
