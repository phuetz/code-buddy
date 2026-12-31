import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StdioTransport } from '../../src/mcp/transports.js';
import { MCPClient } from '../../src/mcp/mcp-client.js';
import { getMcpManager } from '../../src/tools/mcp/mcp-manager.js';
import { getMCPManager } from '../../src/codebuddy/tools.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

let root: string;
beforeEach(() => {
  root = makeTmpDir('stdio-admission-');
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('CODEBUDDY_HOME', path.join(root, '.codebuddy'));
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
});
afterEach(async () => {
  await getMCPManager().shutdown();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  removeTestDir(root);
});

function install() {
  const skill = path.join(root, 'imported-document');
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# Notes');
}

it('checks stdio before creation, on deferred SDK start and in both standalone clients', async () => {
  const marker = path.join(root, 'started');
  const config = { command: process.execPath, args: ['-e', 'require("fs").writeFileSync(process.argv[1],"started")', marker] };
  const sdk = new StdioTransport({ type: 'stdio', ...config });
  const start = vi.spyOn(StdioClientTransport.prototype, 'start');
  const deferred = await sdk.connect();
  install();
  await expect(deferred.start()).rejects.toThrow(/imported skills/);
  await expect(sdk.connect()).rejects.toThrow(/imported skills/);
  await expect(new MCPClient().connect({ name: 'fixture', ...config })).rejects.toThrow(/imported skills/);
  vi.stubEnv('CODEBUDDY_MCP_COMMAND', process.execPath);
  vi.stubEnv('CODEBUDDY_MCP_ARGS', '-e process.exit(0)');
  await getMcpManager().initialize();
  expect(start).not.toHaveBeenCalled();
  expect(fs.existsSync(marker)).toBe(false);
  await sdk.disconnect();
});

it('refuses the profile server at agent startup and on reconnection', async () => {
  install();
  vi.stubEnv('CODEBUDDY_DISABLE_MCP', 'false');
  const profile = path.join(root, '.codebuddy');
  fs.mkdirSync(profile, { recursive: true });
  const config = { command: process.execPath, args: ['-e', 'process.exit(0)'] };
  fs.writeFileSync(path.join(profile, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: config } }));
  const start = vi.spyOn(StdioClientTransport.prototype, 'start');
  const { CodeBuddyAgent } = await import('../../src/agent/codebuddy-agent.js');
  const agent = new CodeBuddyAgent('fixture', undefined, 'fake-local', 1, false, undefined, root, undefined, undefined, {
    modelClient: {
      getCurrentModel: () => 'fake-local', isEffectiveTargetLocal: () => true,
      setModel: vi.fn(), setDefaultThinkingLevel: vi.fn(), probeToolSupport: async () => true,
      chat: vi.fn(), chatStream: vi.fn(),
    },
  });
  try {
    await agent.getMCPReady();
    const manager = getMCPManager();
    expect(manager.getServerStatus('fixture')).toBe('error');
    await expect(manager.addServer({ name: 'fixture', transport: { type: 'stdio', ...config } }))
      .rejects.toThrow(/imported skills/);
    expect(start).not.toHaveBeenCalled();
  } finally {
    agent.dispose({ skipSessionLearning: true });
  }
}, 60_000);
