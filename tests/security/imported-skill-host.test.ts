import { modelHttp } from '../../src/providers/model-http.js';
import { getWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { pathsOfToolCall } from '../../src/security/permission-modes.js';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as osSandbox from '../../src/sandbox/os-sandbox.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { findImportedScriptHits } from '../../src/tools/bash/imported-skill-guard.js';
import { CodeExecTool } from '../../src/tools/code-exec-tool.js';
import { AgentSDK } from '../../src/sdk/agent-sdk.js';
import { executeCompanionTool } from '../../src/companion/companion-toolset.js';
import { createDefaultRegistrations, createToolManager } from '../../src/tools/tool-manager.js';
import { postWriteSyntaxWarning } from '../../src/tools/post-write-syntax-check.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { Subagent, PREDEFINED_SUBAGENTS } from '../../src/agent/subagents.js';
import { ReviewerAgent } from '../../src/agent/multi-agent/agents/reviewer-agent.js';
import { createBuiltinPrimaryTools, createTestToolRegistry } from '../../src/tools/registry/index.js';
import { TOOL_ALIASES } from '../../src/tools/registry/tool-alias-map.js';
import inventory from '../../src/config/data/imported-skill-tools.json';
import { hasImportedSkills, importedToolRefusal } from '../../src/security/imported-skill-host.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { getPolicyManager } from '../../src/security/tool-policy/index.js';
import { PolicyEngine } from '../../src/security/policy-engine.js';
import * as rules from '../../src/security/declarative-rules.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { LocalTransport } from '../../src/nodes/transports/local-transport.js';
import { runScriptCommand } from '../../src/scheduler/script-runner.js';
import { evaluateCronPreCheck } from '../../src/scheduler/pre-check-runner.js';
import { runWatchdog } from '../../src/scheduler/watchdog-handlers.js';
import { DeviceTool } from '../../src/tools/device-tool.js';
import { executeCronjobTool } from '../../src/tools/cronjob-tool.js';
import { TaskVerifyTool } from '../../src/tools/registry/lessons-tools.js';
import { BuildProjectTool } from '../../src/tools/build-project-tool.js';
import { TestRunnerTool } from '../../src/tools/test-runner-tool.js';
import { FormatProjectTool } from '../../src/tools/format-project-tool.js';
import { LintProjectTool } from '../../src/tools/lint-project-tool.js';
import { DeployTool } from '../../src/tools/deploy-tool.js';
import { executeScanVulnerabilities } from '../../src/security/dependency-vuln-scanner.js';
import { DockerOperationTool } from '../../src/tools/registry/docker-tools.js';
import { KubernetesOperationTool } from '../../src/tools/registry/kubernetes-tools.js';
import { JSReplTool } from '../../src/tools/js-repl.js';
import { AppServerTool } from '../../src/tools/app-server-tool.js';
import { OfficeMacroTool } from '../../src/tools/office-macro-tool.js';
import { NotebookTool } from '../../src/tools/notebook-tool.js';

let root: string;
const refusal = { success: false, error: expect.stringMatching(/host execution refused.*imported skills/i) };
const call = (name: string, args = {}) => ({
  id: 'probe-' + name, type: 'function' as const, function: { name, arguments: JSON.stringify(args) },
});
const schema = (name: string) => ({
  name, description: name, parameters: { type: 'object' as const, properties: {}, required: [] },
});
const tools = ['view_file', 'create_file', 'shell_exec'].map(name => ({ type: 'function' as const, function: schema(name) }));
function handler() {
  return new ToolHandler({
    checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never, hooksManager: { executeHooks: async () => [] } as never,
    marketplace: {} as never, repairCoordinator: { isRepairEnabled: () => false } as never,
  });
}
function install() {
  const skill = path.join(root, 'imported-document');
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# Documentation');
}

beforeEach(() => {
  root = fs.realpathSync(makeTmpDir('host-review-'));
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
  vi.stubEnv('CODEBUDDY_HOME', path.join(root, 'profile'));
});
afterEach(() => {
  PolicyEngine.getInstance().releaseKillSwitch();
  getPolicyManager().clearSessionOverride('view_file');
  resetPermissionModeManager();
  ConfirmationService.getInstance().setInteractiveBridge(null);
  ConfirmationService.getInstance().resetSession();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTestDir(root);
});

it('classifies every built-in adapter exactly once, including optional and Windows tools', () => {
  const names = createBuiltinPrimaryTools({
    includeWindowsTools: true, includeSelfImproveTools: true, includeContextZoomTools: true, includeControlTools: true,
  }).map(tool => tool.name).sort();
  // Include non-registry special dispatch and the two legacy-only factories.
  const source = fs.readFileSync('src/agent/tool-handler.ts', 'utf8');
  const handlers = source.slice(source.indexOf('// Handle special tool prefixes'), source.indexOf('} else if (this.registry.has(toolName))'));
  const special = Array.from(handlers.matchAll(/toolName === ['"]([^'"]+)['"]/g), match => match[1]!);
  expect(special).toContain('edit_file');
  names.push(...special, ...createDefaultRegistrations().map(tool => tool.name).filter(name => !names.includes(name)));
  names.sort();
  const reviewed = Object.values(inventory).flat();
  expect([...new Set(reviewed)].sort()).toEqual(names);
  expect(reviewed).toHaveLength(names.length);
  expect(inventory.refused).toEqual(expect.arrayContaining(['glob', 'todo']));
  expect(inventory.guarded).toEqual(['bash', 'code_exec', 'execute_code']);
  install();
  for (const name of inventory.refused) expect(importedToolRefusal(name), name).toMatchObject(refusal);
  for (const [alias, name] of Object.entries(TOOL_ALIASES)) {
    expect(importedToolRefusal(alias), alias).toEqual(importedToolRefusal(name));
  }
  expect(importedToolRefusal('view_file')).toBeUndefined();
});

it('rechecks the default profile and refuses an unreadable inventory', () => {
  fs.mkdirSync(path.join(root, 'ordinary-skill'));
  fs.writeFileSync(path.join(root, 'ordinary-skill', 'SKILL.md'), '# Local');
  expect(hasImportedSkills()).toBe(false);
  fs.mkdirSync(path.join(root, 'profile', 'skills', 'imported-empty'), { recursive: true });
  expect(hasImportedSkills()).toBe(true);
  vi.stubEnv('CODEBUDDY_HOME', path.join(root, 'unused'));
  const invalid = path.join(root, 'not-a-directory');
  fs.writeFileSync(invalid, '');
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', invalid);
  expect(importedToolRefusal('new_launcher')).toMatchObject(refusal);
});

it('refuses an unreviewed registry entry after an import, even without ToolHandler', async () => {
  const registry = createTestToolRegistry();
  const execute = vi.fn(async () => ({ success: true }));
  const name = 'new_launcher';
  registry.register({ name, description: name, execute, getSchema: () => schema(name) });
  expect(await registry.execute(name, {})).toMatchObject({ success: true });
  install();
  expect(await registry.execute(name, {})).toMatchObject(refusal);
  expect(execute).toHaveBeenCalledOnce();
});

it.each(['dontAsk', 'bypassPermissions', 'default'] as const)('refuses before callbacks, flags and automatic approvals in %s', async mode => {
  install();
  vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'true');
  getPermissionModeManager().setMode(mode);
  const service = ConfirmationService.getInstance();
  service.setSessionFlag('allOperations', true);
  service.setSessionFlag('bashCommands', true);
  const agent = handler();
  const approve = vi.fn(async () => ({ confirmed: true, dontAskAgain: true }));
  agent.setConfirmationCallback(approve);
  service.setInteractiveBridge(approve);
  for (const name of ['device_manage', 'agent_device', 'cronjob', 'task_verify', 'test_runner', 'build_project',
    'lint_project', 'format_project', 'scan_vulnerabilities', 'deploy', 'docker', 'shell_docker', 'kubernetes',
    'shell_k8s', 'git', 'app_server', 'js_repl', 'office_macro_execute', 'plugin__probe', 'mcp__probe']) {
    expect(await agent.executeTool(call(name, { action: 'run', operation: 'exec' })), name).toMatchObject(refusal);
  }
  expect(approve).not.toHaveBeenCalled();
});

it.each(['kill switch', 'declarative deny'])('retains the %s before an integrator callback', async reason => {
  install();
  const agent = handler();
  const callback = vi.fn(async () => true);
  agent.setConfirmationCallback(callback);
  getPolicyManager().setSessionOverride('view_file', 'confirm');
  if (reason === 'kill switch') PolicyEngine.getInstance().engageKillSwitch('test stop');
  else vi.spyOn(rules, 'checkDeclarativePermission').mockReturnValue('deny');
  const result = await agent.executeTool(call('view_file', { path: 'README.md' }));
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/cancelled/i);
  expect(callback).not.toHaveBeenCalled();
});

it('refuses direct launches before starting a process, server, container or VM', async () => {
  install();
  ConfirmationService.getInstance().setSessionFlag('bashCommands', true);
  expect(await new DeviceTool().execute({ action: 'pair', transport: 'local', name: 'probe', deviceId: 'local' })).toMatchObject(refusal);
  expect(await new LocalTransport().execute('echo probe')).toMatchObject({ exitCode: 1, stderr: refusal.error });
  expect(await new TaskVerifyTool().execute({ workDir: root, checks: ['tests'] })).toMatchObject(refusal);
  for (const tool of [new TestRunnerTool(), new BuildProjectTool(), new LintProjectTool(), new FormatProjectTool()]) {
    expect(await tool.execute({ root }), tool.name).toMatchObject(refusal);
  }
  expect(await new DeployTool().execute({ action: 'deploy', platform: 'fly' })).toMatchObject(refusal);
  expect(await executeScanVulnerabilities({ path: root })).toMatchObject(refusal);
  for (const operation of ['run', 'build', 'exec', 'compose_up']) {
    expect(await new DockerOperationTool().execute({ operation })).toMatchObject(refusal);
  }
  for (const operation of ['apply', 'exec', 'port_forward']) {
    expect(await new KubernetesOperationTool().execute({ operation })).toMatchObject(refusal);
  }
  expect(await new AppServerTool().start({ command: 'echo probe', url: 'http://localhost:5173', env: { NODE_OPTIONS: '' } })).toMatchObject(refusal);
  expect(await new JSReplTool().execute({ code: '1 + 1' })).toMatchObject(refusal);
  expect(await new OfficeMacroTool().execute({ application: 'Excel', type: 'vba', macroCode: '' })).toMatchObject(refusal);
  expect(await new NotebookTool().execute({ action: 'kernel_start', path: 'test.ipynb' })).toMatchObject(refusal);
});

it('stops creation, manual runs and already scheduled commands including pre-checks and watchdogs', async () => {
  install();
  const command = { executable: 'node', args: ['--version'], cwd: root, allowedExecutables: ['extra'] };
  for (const action of ['create', 'resume', 'run']) {
    expect(await executeCronjobTool({ action, command, id: 'probe' })).toMatchObject(refusal);
  }
  await expect(runScriptCommand(command)).rejects.toThrow(/imported skills/);
  expect(await evaluateCronPreCheck({ type: 'command', command })).toMatchObject({ shouldRun: false, reason: refusal.error });
  expect(await runWatchdog({ checks: [{ type: 'build', command }] })).toMatchObject({
    ok: false, checks: [{ status: 'error', summary: expect.stringMatching(/imported skills/) }],
  });
});

it('enforces the actual subagent schemas and denies aliases of blacklisted tools', async () => {
  install();
  const chat = vi.fn().mockResolvedValueOnce({ choices: [{ message: {
    tool_calls: [call('create_file'), call('shell_exec'), call('view_file')],
  } }] }).mockResolvedValue({ choices: [{ message: { content: 'done' } }] });
  const execute = vi.fn(async (_call: ReturnType<typeof call>) => ({ success: true, output: 'ok' }));
  const agent = new Subagent({ chat }, { ...PREDEFINED_SUBAGENTS.Explore, tools: ['view_file', 'shell_exec'] });
  await agent.run('read', '', tools, execute);
  expect(execute.mock.calls.map(args => args[0])).toEqual([call('view_file')]);
});

it('checks the multi-agent reviewer whitelist again at execution', async () => {
  install();
  const chat = vi.fn().mockResolvedValueOnce({ choices: [{ message: {
    tool_calls: [call('create_file'), call('view_file')],
  } }] }).mockResolvedValue({ choices: [{ message: { content: 'done' } }] });
  class Reviewer extends ReviewerAgent {
    async review(execute: Parameters<ReviewerAgent['execute']>[3]) {
      this.client.chat = chat;
      this.isRunning = true;
      this.startTime = Date.now();
      return this.runAgentLoop(this.filterTools(tools), execute, { query: 'read', workspaceRoot: root });
    }
  }
  const execute = vi.fn(async (_call: ReturnType<typeof call>) => ({ success: true, output: 'ok' }));
  await new Reviewer('test', undefined, { model: 'test' }).review(execute);
  expect(execute.mock.calls.map(args => args[0])).toEqual([call('view_file')]);
});

it('reports nested document coverage and names imported files in the exact argv host prompt', async () => {
  install();
  const hits = findImportedScriptHits("sh -c 'make -C .'", root, [], process.env, 'shell', 0, [], [], true);
  expect(hits.some(hit => hit.covering?.startsWith('make over '))).toBe(true);
  vi.stubEnv('CODEBUDDY_NATIVE_SANDBOX', undefined);
  vi.spyOn(osSandbox, 'createSandboxForMode').mockResolvedValue({ isAvailable: async () => false } as never);
  const review = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
  const tool = new BashTool();
  try {
    expect((await tool.shellFreeExec(['echo', 'probe'], 5000, root)).success).toBe(false);
    expect(review).toHaveBeenCalledWith(expect.objectContaining({
      forcePrompt: true, content: expect.stringMatching(/imported skill files/),
      filename: JSON.stringify(['echo', 'probe']),
    }), 'bash');
  } finally { tool.dispose(); }
});

it('requires a new decision even for a calculation in code_exec', async () => {
  install();
  vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'true');
  const review = vi.fn(async () => ({ confirmed: false, feedback: 'declined' }));
  ConfirmationService.getInstance().setInteractiveBridge(review);
  expect(await new CodeExecTool().execute({ code: 'return 1' })).toMatchObject({ success: false, error: 'declined' });
  expect(review).toHaveBeenCalledWith(expect.objectContaining({ forcePrompt: true }));
});

it('applies the same refusal to direct companion, custom SDK and legacy dispatch', async () => {
  install();
  const execute = vi.fn(async () => ({ success: true }));
  const name = 'web_search';
  const registry = createTestToolRegistry();
  registry.register({ name, description: name, execute, getSchema: () => schema(name) });
  const confirmationService = ConfirmationService.getInstance();
  confirmationService.setInteractiveBridge(async () => ({ confirmed: true }));
  expect(await executeCompanionTool(name, {}, {
    registry, confirmationService, env: { CODEBUDDY_COMPANION_TOOLS_ENABLED: 'true' },
    identity: { role: 'owner', channel: 'pwa', confidence: 'high', reason: 'test' },
  })).toMatchObject(refusal);
  const manager = createToolManager();
  manager.register({
    name, description: name, factory: () => ({ name, description: name, execute }),
    defaultPermission: 'always', defaultTimeout: 1, readOnly: true,
  });
  expect(await manager.execute(name, {}, { skipPermissionCheck: true })).toMatchObject(refusal);
  const sdk = new AgentSDK();
  sdk.addTool({ name: 'view_file', description: 'custom', parameters: {}, execute: async () => {
    await execute();
    return 'done';
  } });
  await expect(sdk.run('@tool view_file {}')).rejects.toThrow(/imported skills/);
  expect(execute).not.toHaveBeenCalled();
  const file = path.join(root, 'syntax.js');
  fs.writeFileSync(file, 'const value = 42;');
  expect(postWriteSyntaxWarning(file)).toContain('skipped');
});

it('does not reuse a pre-import session approval for a new launcher', async () => {
  const name = 'new_launcher';
  const agent = handler();
  const { getFormalToolRegistry } = await import('../../src/tools/registry/index.js');
  const registry = getFormalToolRegistry();
  const execute = vi.fn(async () => ({ success: true, output: 'ok' }));
  registry.register({ name, description: name, execute, getSchema: () => schema(name) });
  getPolicyManager().setSessionOverride(name, 'confirm');
  const review = vi.fn(async () => ({ confirmed: true, dontAskAgain: true }));
  ConfirmationService.getInstance().setInteractiveBridge(review);
  try {
    expect(await agent.executeTool(call(name))).toMatchObject({ success: true });
    expect(await agent.executeTool(call(name))).toMatchObject({ success: true });
    expect(review).toHaveBeenCalledOnce();
    install();
    expect(await agent.executeTool(call(name))).toMatchObject(refusal);
    expect(execute).toHaveBeenCalledTimes(2);
  } finally {
    getPolicyManager().clearSessionOverride(name);
    registry.unregister(name);
  }
});

it.each([false, true])('uses one callback per ordinary editor action (TTY=%s)', async tty => {
  install();
  const agent = handler();
  agent.setWorkingDirectory(root);
  const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: tty });
  vi.stubEnv('CODEBUDDY_HEADLESS', String(!tty));
  const callback = vi.fn(async () => true);
  agent.setConfirmationCallback(callback);
  const second = vi.fn(async () => ({ confirmed: false }));
  if (tty) ConfirmationService.getInstance().setInteractiveBridge(second);
  try {
    const write = await agent.executeTool(call('create_file', { path: 'example.txt', content: 'first' }));
    expect(write.success, write.error).toBe(true);
    const change = await agent.executeTool(call('str_replace_editor', { path: 'example.txt', old_str: 'first', new_str: 'second' }));
    expect(change.success, change.error).toBe(true);
    expect(fs.readFileSync(path.join(root, 'example.txt'), 'utf8')).toBe('second');
    expect(callback).toHaveBeenCalledTimes(2);
    expect(second).not.toHaveBeenCalled();
  } finally {
    if (original) Object.defineProperty(process.stdin, 'isTTY', original);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
  }
});

it.each([['write_file', 'patch'], ['file_write', 'file_edit']])('shows the actual diff once for %s and %s', async (write, patch) => {
  install();
  const agent = handler();
  agent.setWorkingDirectory(root);
  const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  vi.stubEnv('CODEBUDDY_HEADLESS', 'false');
  const review = vi.fn(async () => ({ confirmed: true }));
  ConfirmationService.getInstance().setInteractiveBridge(review);
  try {
    const created = await agent.executeTool(call(write, { path: 'example.txt', content: 'first' }));
    expect(created.success, created.error).toBe(true);
    const changed = await agent.executeTool(call(patch, { path: 'example.txt', old_str: 'first', new_str: 'second' }));
    expect(changed.success, changed.error).toBe(true);
    expect(review).toHaveBeenCalledTimes(2);
    expect(review).toHaveBeenLastCalledWith(expect.objectContaining({ content: expect.stringContaining('+second') }));
  } finally {
    if (original) Object.defineProperty(process.stdin, 'isTTY', original);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
  }
});

it('does not delegate a boundary crossing to a callback', async () => {
  install();
  const agent = handler();
  agent.setWorkingDirectory(root);
  const callback = vi.fn(async () => true);
  agent.setConfirmationCallback(callback);
  const reject = vi.fn(async () => ({ confirmed: false }));
  ConfirmationService.getInstance().setInteractiveBridge(reject);
  const result = await agent.executeTool(call('create_file', { path: '../outside.txt', content: 'probe' }));
  expect(result.success).toBe(false);
  expect(callback).not.toHaveBeenCalled();
});

it.each([false, true])('edits through Morph after just one callback (TTY=%s)', async tty => {
  install();
  vi.stubEnv('MORPH_API_KEY', 'fixture');
  vi.stubEnv('CODEBUDDY_HEADLESS', String(!tty));
  const agent = handler();
  agent.setWorkingDirectory(root);
  const target = path.join(root, 'sample.txt');
  fs.writeFileSync(target, 'original');
  const callback = vi.fn(async () => true);
  agent.setConfirmationCallback(callback);
  const second = vi.fn(async () => ({ confirmed: false }));
  if (tty) ConfirmationService.getInstance().setInteractiveBridge(second);
  const post = vi.spyOn(modelHttp, 'post').mockResolvedValue({
    data: { choices: [{ message: { content: 'replacement' } }] },
  } as never);
  const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: tty });
  try {
    const result = await agent.executeTool(call('edit_file', {
      target_file: 'sample.txt', instructions: 'change', code_edit: 'replacement',
    }));
    expect(result.success, result.error).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('replacement');
    expect(post).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
  } finally {
    if (original) Object.defineProperty(process.stdin, 'isTTY', original);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
  }
});

it('keeps patch boundaries in the service even when workspace isolation is disabled', async () => {
  install();
  const agent = handler();
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  agent.setWorkingDirectory(cwd);
  const callback = vi.fn(async () => true);
  agent.setConfirmationCallback(callback);
  const reject = vi.fn(async () => ({ confirmed: false }));
  ConfirmationService.getInstance().setInteractiveBridge(reject);
  const isolation = getWorkspaceIsolation();
  const enabled = isolation.getConfig().enabled;
  isolation.setEnabled(false);
  try {
    const patch = '*** Begin Patch\n*** Add File: ../outside.txt\n+probe\n*** End Patch';
    const result = await agent.executeTool(call('apply_patch', { patch }));
    expect(result.success).toBe(false);
    expect(callback).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'outside.txt'))).toBe(false);
    const move = '*** Begin Patch\r\n*** Update File: a\r\n*** Move to: ../b\r\n*** Delete File: c\r\n*** End Patch';
    expect(pathsOfToolCall({ patch: move }, 'apply_patch')).toEqual(['a', '../b', 'c']);
  } finally {
    isolation.setEnabled(enabled);
  }
});

async function streamed(agent: ToolHandler, name: string, args: Record<string, unknown>) {
  const stream = agent.executeToolStreaming(call(name, args));
  let next = await stream.next();
  const chunks = [];
  while (!next.done) {
    chunks.push(next.value);
    next = await stream.next();
  }
  return { ...next.value, chunks };
}

it('normalizes streaming local calls before filtering, admission and dispatch', async () => {
  install();
  const agent = handler();
  agent.setWorkingDirectory(root);
  agent.setConfirmationCallback(async () => true);
  const write = await streamed(agent, 'thought_tool_call_1.create_file', { filename: 'local.txt', text: 'local content' });
  expect(write.success, write.error).toBe(true);
  const read = await streamed(agent, 'thought_tool_call_1.view_file', { filename: 'local.txt' });
  expect(read.output, read.error).toContain('local content');
  expect(await streamed(agent, 'thought_tool_call_1.unknown', {})).toMatchObject(refusal);
});

it.each(['terminal', 'shell_exec'])('routes %s through bash hooks, session cd and streaming', async name => {
  install();
  const agent = handler();
  agent.setWorkingDirectory(root);
  fs.mkdirSync(path.join(root, 'next'));
  const hooks = vi.spyOn(agent['deps'].hooksManager, 'executeHooks');
  const change = await agent.executeTool(call(name, { command: 'cd next' }));
  expect(change.success, change.error).toBe(true);
  expect(agent.getWorkingDirectory()).toBe(path.join(root, 'next'));
  expect(hooks).toHaveBeenCalledWith('pre-bash', expect.objectContaining({ command: 'cd next' }));
  const run = vi.spyOn(agent.bash, 'executeStreaming').mockImplementation(async function* () {
    yield 'chunk';
    return { success: true, output: 'chunk' };
  });
  for (const callName of [name, 'execute_command', 'thought_tool_call_1.bash']) {
    expect(await streamed(agent, callName, { command: 'echo probe' })).toMatchObject({ success: true, chunks: ['chunk'] });
  }
  expect(run).toHaveBeenCalledTimes(3);
});
