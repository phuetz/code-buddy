import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CodeBuddyMCPServer } from '../../src/mcp/mcp-server.js';
import { BuddyMemoryClient } from '../../src/memory/buddy-memory-client.js';
import { integrationSearch } from '../../src/integrations/host-command.js';
import { McpServer } from '../../src/integrations/mcp/mcp-server.js';
import { JsonRpcServer } from '../../src/integrations/json-rpc/server.js';
import { SSHTransport } from '../../src/nodes/transports/ssh-transport.js';
import { ADBTransport } from '../../src/nodes/transports/adb-transport.js';
import { SshSandbox } from '../../src/sandbox/ssh-sandbox.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { executeInWorkspaceSandbox, workspaceSandboxIssue } from '../../src/tools/bash/execution-policy.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

// A regression must never operate the tester's real desktop or run the Rust engine.
const status = vi.hoisted(() => vi.fn(() => 'status fixture'));
vi.mock('child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), execSync: status,
}));
const unexpected = vi.hoisted(() => vi.fn(() => { throw new Error('unexpected host call'); }));
vi.mock('../../src/desktop-automation/index.js', () => ({ getDesktopAutomation: unexpected }));
vi.mock('../../src/desktop-automation/smart-snapshot.js', () => ({ getSmartSnapshotManager: unexpected }));
vi.mock('../../src/tools/screenshot-tool.js', () => ({ ScreenshotTool: class { capture = unexpected; } }));
vi.mock('../../src/memory/collective-knowledge-graph.js', () => ({ getCollectiveKnowledgeGraph: unexpected }));

let root: string;
const denied = expect.stringMatching(/imported skills/i);
beforeEach(() => {
  root = fs.realpathSync(makeTmpDir('interfaces-'));
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  ConfirmationService.getInstance().resetSession();
  removeTestDir(root);
});
function install() {
  const skill = path.join(root, 'imported-document');
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# Notes');
}

it.each([true, false])('guards supplemental MCP tools at invocation (compact=%s)', async compact => {
  vi.stubEnv('CODEBUDDY_MCP_COMPACT', String(compact));
  vi.stubEnv('CODEBUDDY_MCP_DESKTOP_CONTROL', '1');
  vi.stubEnv('CODEBUDDY_CKG_ENGINE', 'rust');
  const server = new CodeBuddyMCPServer({ workingDirectory: root, allowWrite: true });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'fixture', version: '1' });
  try {
    await server.connect(remote);
    await client.connect(local);
    install();
    const tools = {
      desktop_screenshot: {}, desktop_snapshot: {}, desktop_click: { x: 1, y: 1 },
      desktop_move_mouse: { x: 1, y: 1 }, desktop_type: { text: 'probe' }, desktop_key: { key: 'tab' },
      ckg_recall: { query: 'probe' }, ckg_ingest: { text: 'probe' },
    };
    for (const [name, args] of Object.entries(tools)) {
      const call = { name, arguments: args };
      const result = await client.callTool(compact ? { name: 'tool_call', arguments: call } : call);
      expect(result, name).toMatchObject({ isError: true, content: [{ text: denied }] });
    }
    expect(unexpected).not.toHaveBeenCalled();
    const rust = new BuddyMemoryClient({ ledgerPath: path.join(root, 'ledger') });
    expect(rust.available()).toBe(false);
    expect(rust['child']).toBeNull();
    status.mockClear();
    const context = await client.readResource({ uri: 'codebuddy://project/context' });
    expect(context.contents[0]?.text).not.toMatch(/Git Status|Error loading/);
    expect(status).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.stop();
  }
}, 60_000);

it('rechecks the read-only context resource after an import', async () => {
  const server = new CodeBuddyMCPServer({ workingDirectory: root, allowWrite: false });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'fixture', version: '1' });
  try {
    await server.connect(remote);
    await client.connect(local);
    status.mockClear();
    const resource = { uri: 'codebuddy://project/context' };
    expect((await client.readResource(resource)).contents[0]?.text).toContain('status fixture');
    install();
    expect((await client.readResource(resource)).contents[0]?.text).not.toContain('Git Status');
    expect(status).toHaveBeenCalledOnce();
  } finally {
    await client.close();
    await server.stop();
  }
});

it.skipIf(process.platform === 'win32')('keeps literal search arguments and the file filter without imports', async () => {
  const file = path.join(root, 'two words.txt');
  fs.writeFileSync(file, '-probe with spaces');
  fs.writeFileSync(path.join(root, 'skip.md'), '-probe with spaces');
  expect(await integrationSearch('-probe with spaces', root, true, '*.txt')).toEqual([file]);
});

it('refuses direct device transports and both historical stdio integrations', async () => {
  const mcp = new McpServer({ workdir: root });
  const rpc = new JsonRpcServer({ workdir: root });
  install();
  for (const Transport of [SSHTransport, ADBTransport]) {
    const device = new Transport({ deviceId: 'local' });
    expect(await device.execute('echo probe')).toMatchObject({ exitCode: 1, stderr: denied });
    await expect(device.uploadFile('probe', 'probe')).rejects.toThrow(/imported skills/);
  }
  for (const name of ['execute_shell', 'git_status', 'search_content', 'fcs_execute']) {
    expect(await mcp['handleToolsCall']({ name })).toMatchObject({ isError: true, content: [{ text: denied }] });
  }
  await expect(mcp['handleResourcesRead']({ uri: 'codebuddy://git' })).rejects.toThrow(/imported skills/);
  for (const name of ['execute_command', 'search_files']) {
    expect(await rpc['handleToolsCall']({ name, arguments: {} })).toMatchObject({ success: false, error: denied });
  }
  expect(await rpc['handleFcsExecute']({ script: '' })).toMatchObject({ success: false, error: denied });
  await expect(rpc['handleGitStatus']()).rejects.toThrow(/imported skills/);
  await expect(rpc['handleGitDiff']({})).rejects.toThrow(/imported skills/);
});

it.each(['localhost', '127.0.0.1'])('refuses the SSH backend without escalation on %s', async host => {
  install();
  const hosts = { local: { host } };
  vi.stubEnv('CODEBUDDY_SANDBOX_BACKEND', 'ssh');
  vi.stubEnv('CODEBUDDY_SSH_HOST', 'local');
  vi.stubEnv('CODEBUDDY_SSH_HOSTS', JSON.stringify({ hosts }));
  vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'true');
  const probe = vi.fn(() => true);
  const ssh = new SshSandbox({ hosts, defaultHost: 'local', hasSshClient: probe });
  expect((await ssh.execute('echo probe')).error).toEqual(denied);
  expect(probe).not.toHaveBeenCalled();
  const issue = { available: false, reason: denied };
  expect(await workspaceSandboxIssue('echo probe', root)).toMatchObject(issue);
  expect(await executeInWorkspaceSandbox('echo probe', root, 5000)).toMatchObject(issue);
  const tool = new BashTool();
  try {
    expect((await tool.execute('echo probe', 5000, root)).error).toEqual(denied);
    const stream = tool.executeStreaming('echo probe', 5000, root);
    let next = await stream.next();
    while (!next.done) next = await stream.next();
    expect(next.value.error).toEqual(denied);
  } finally { tool.dispose(); }
});
