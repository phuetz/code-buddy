import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { CodeBuddyMCPServer, type CodeBuddyMCPServerOptions } from '../../src/mcp/mcp-server.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

const clients: Client[] = [];
const servers: CodeBuddyMCPServer[] = [];
let workspace: string;

async function session(compact: boolean | undefined, options: CodeBuddyMCPServerOptions = {}, elicitation = false) {
  if (compact === undefined) delete process.env.CODEBUDDY_MCP_COMPACT;
  else vi.stubEnv('CODEBUDDY_MCP_COMPACT', compact ? 'true' : 'false');
  const server = new CodeBuddyMCPServer({ workingDirectory: workspace, ...options });
  const client = new Client({ name: 'compact-test', version: '1' }, { capabilities: elicitation ? { elicitation: { form: {} } } : {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  servers.push(server);
  clients.push(client);
  await server.connect(b);
  await client.connect(a);
  return { server, client };
}

function text(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as { text?: string }[]).map(block => block.text ?? '').join('\n');
}

describe('compact MCP exposure and dispatch', () => {
  beforeEach(() => {
    vi.stubEnv('CODEBUDDY_MCP_TOOLS', '');
    vi.stubEnv('CODEBUDDY_MCP_ALLOW_WRITE', 'false');
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'false');
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-compact-'));
    fs.writeFileSync(path.join(workspace, 'lecture.txt'), 'compact marker\n');
    ConfirmationService.getInstance().resetSession();
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close();
    for (const server of servers.splice(0)) await server.stop();
    ConfirmationService.getInstance().resetSession();
    vi.unstubAllEnvs();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it.each([undefined, 'false'])('keeps tools/list byte-identical to the assembled default fixture with %s', async value => {
    const { client } = await session(value === undefined ? undefined : false);
    const baseline = fs.readFileSync(path.resolve('tests/fixtures/mcp/tools-list-default.json'), 'utf8');
    expect(JSON.stringify(await client.listTools())).toBe(baseline);
  });

  it.each([undefined, 'false', '1', 'TRUE', 'on'])('does not enable compact mode with %s', async value => {
    await session(false);
    if (value === undefined) delete process.env.CODEBUDDY_MCP_COMPACT;
    else vi.stubEnv('CODEBUDDY_MCP_COMPACT', value);
    const server = new CodeBuddyMCPServer();
    expect(server.getExposedToolNames()).not.toContain('tool_call');
  });

  it('lists five usual tools and the two generic tools, keeping names and summary consistent', async () => {
    const { client, server } = await session(true);
    const listed = await client.listTools();
    expect(listed.tools.map(tool => tool.name)).toEqual([
      'view_file', 'list_directory', 'search', 'read_file', 'find_symbols', 'tool_search', 'tool_call',
    ]);
    expect(server.getExposedToolNames()).toEqual(listed.tools.map(tool => tool.name));
    expect(server.getExposureSummary().exposed).toBe(7);
    expect(listed.tools.find(tool => tool.name === 'tool_call')?.annotations?.readOnlyHint).toBe(true);
  });

  it('searches French metadata in the allowed catalog and returns callable schemas', async () => {
    const { client } = await session(true, { tools: 'read_file,list_directory' });
    const result = await client.callTool({ name: 'tool_search', arguments: { query: 'lire fichier', max_results: 1 } });
    const found = JSON.parse(text(result)) as { tools: { name: string; inputSchema: object }[] };
    expect(found.tools).toHaveLength(1);
    expect(found.tools[0]).toMatchObject({ name: 'read_file', inputSchema: { required: ['path'] } });
    const forbidden = await client.callTool({ name: 'tool_search', arguments: { query: 'bash create_file' } });
    expect(JSON.parse(text(forbidden)).tools.every((tool: { name: string }) => ['read_file', 'list_directory'].includes(tool.name))).toBe(true);
    const empty = await client.callTool({ name: 'tool_search', arguments: { query: 'zzzznotaword' } });
    expect(JSON.parse(text(empty)).tools).toEqual([]);
  });

  it.each([false, true])('returns redacted project observations with compact=%s', async compact => {
    const fake = 'ghp_' + 'X'.repeat(36);
    fs.writeFileSync(path.join(workspace, 'work.ts'), '// TODO: ship later ' + fake);
    const { client } = await session(compact);
    const call = { name: 'todo_scan', arguments: { root: '.' } };
    const result = await client.callTool(compact ? { name: 'tool_call', arguments: call } : call);
    expect(text(result)).toContain('work.ts:1');
    expect(text(result)).toContain('ship later [REDACTED');
    expect(text(result)).not.toContain(fake);
  });

  it('matches direct results for hidden tools and validates the target schema before dispatch', async () => {
    const { client } = await session(true);
    const args = { path: path.join(workspace, 'lecture.txt') };
    const direct = await client.callTool({ name: 'read_file', arguments: args });
    const generic = await client.callTool({ name: 'tool_call', arguments: { name: 'read_file', arguments: args } });
    expect(generic).toEqual(direct);
    expect(text(generic)).toContain('compact marker');
    const invalid = await client.callTool({ name: 'tool_call', arguments: { name: 'read_file', arguments: {} } });
    expect(invalid.isError).toBe(true);
    expect(text(invalid)).toMatch(/validation|invalid arguments/i);
    const hidden = await client.callTool({ name: 'tool_call', arguments: { name: 'self_describe', arguments: {} } });
    expect(hidden.isError).not.toBe(true);
  });

  it.each(['bash', 'create_file', 'unknown_tool', 'tool_call', 'tool_search'])('rejects unavailable or recursive target %s', async name => {
    const { client } = await session(true, { tools: 'read_file' });
    const result = await client.callTool({ name: 'tool_call', arguments: { name, arguments: {} } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/not found|recursive/i);
  });

  it('cannot create a file without confirmation, exactly like a direct write', async () => {
    const { client } = await session(true, { allowWrite: true, tools: 'create_file' });
    const args = { path: path.join(workspace, 'denied.txt'), content: 'no' };
    const direct = await client.callTool({ name: 'create_file', arguments: args });
    const generic = await client.callTool({ name: 'tool_call', arguments: { name: 'create_file', arguments: args } });
    expect(generic).toEqual(direct);
    expect(generic.isError).toBe(true);
    expect(text(generic)).toMatch(/cancel|denied|refus|approval|elicit/i);
    expect(fs.existsSync(args.path)).toBe(false);
  });

  it('retains workspace confinement even with explicit auto-confirm', async () => {
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'true');
    const { client } = await session(true, { allowWrite: true, tools: 'apply_patch' });
    const destination = path.join(path.dirname(workspace), `${path.basename(workspace)}-outside.txt`);
    const args = { patch: `*** Begin Patch\n*** Add File: ${destination}\n+no\n*** End Patch` };
    const direct = await client.callTool({ name: 'apply_patch', arguments: args });
    const generic = await client.callTool({ name: 'tool_call', arguments: { name: 'apply_patch', arguments: args } });
    expect(generic).toEqual(direct);
    expect(generic.isError).toBe(true);
    expect(text(generic)).toMatch(/outside workspace|not.*trusted|not allowed/i);
    expect(fs.existsSync(destination)).toBe(false);
  });

  it('confirms the target write with the MCP client and creates the exact content', async () => {
    const { client } = await session(true, { allowWrite: true, tools: 'create_file' }, true);
    const requests: string[] = [];
    client.setRequestHandler(ElicitRequestSchema, async request => {
      requests.push(request.params.message);
      return { action: 'accept', content: { decision: 'accept' } };
    });
    const args = { path: path.join(workspace, 'accepted.txt'), content: 'confirmed marker\n' };
    const result = await client.callTool({ name: 'tool_call', arguments: { name: 'create_file', arguments: args } });
    expect(result.isError, text(result)).not.toBe(true);
    expect(requests.join('\n')).toContain('accepted.txt');
    expect(fs.readFileSync(args.path, 'utf8')).toBe(args.content);
  });

  it('retains protected path denial with auto-confirm', async () => {
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'true');
    const { client } = await session(true, { allowWrite: true, tools: 'apply_patch', workingDirectory: os.homedir() });
    const destination = path.join(os.homedir(), '.ssh', 'private-fixture');
    const args = { patch: `*** Begin Patch\n*** Add File: ${destination}\n+no\n*** End Patch` };
    const direct = await client.callTool({ name: 'apply_patch', arguments: args });
    const generic = await client.callTool({ name: 'tool_call', arguments: { name: 'apply_patch', arguments: args } });
    expect(generic).toEqual(direct);
    expect(generic.isError).toBe(true);
    expect(text(generic)).toMatch(/protected|blocked/i);
    expect(fs.existsSync(destination)).toBe(false);
  });

  it('searches and invokes authorized supplemental tools with their original result', async () => {
    const { client } = await session(true, { allowWrite: true, tools: 'session_list' });
    const found = await client.callTool({ name: 'tool_search', arguments: { query: 'session_list' } });
    expect(JSON.parse(text(found)).tools[0].name).toBe('session_list');
    const direct = await client.callTool({ name: 'session_list', arguments: {} });
    const generic = await client.callTool({ name: 'tool_call', arguments: { name: 'session_list', arguments: {} } });
    expect(generic).toEqual(direct);
  });
});
