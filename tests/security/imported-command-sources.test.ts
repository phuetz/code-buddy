import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { makeShellVerifier } from '../../src/agent/dev-loop/dev-loop.js';
import { runVerificationCommands } from '../../src/agent/autonomous/agentic-coding-edits.js';
import { agenticCodingTaskContractSchema } from '../../src/agent/autonomous/agentic-coding-contract.js';
import { executeSensoryAction } from '../../src/sensory/sensory-action-executor.js';
import { OpenShellBackend } from '../../src/sandbox/openshell-backend.js';
import { StatusLineManager } from '../../src/ui/status-line.js';
import { FileSuggestionProvider } from '../../src/config/advanced-config.js';
import { resolveSecretRef } from '../../src/config/secret-ref.js';
import { PollManager } from '../../src/automation/polls.js';
import { HooksBridge } from '../../cowork/src/main/hooks/hooks-bridge.js';
import { NativeExecutor } from '../../cowork/src/main/sandbox/native-executor.js';
import { MCPManager } from '../../cowork/src/main/mcp/mcp-manager.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import * as rtk from '../../src/tools/bash/rtk-rewrite.js';
import * as childTimeout from '../../src/utils/child-timeout.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

// An approved workspace: the refusal below must come from the imported skills.
trustProjectFixtures();

vi.mock('electron', () => ({ app: {}, BrowserWindow: {}, shell: {} }));
vi.mock('../../cowork/src/main/utils/logger.js', () => ({ log: vi.fn(), logError: vi.fn() }));

let root: string;
const denied = expect.stringMatching(/imported skills/);
function install() {
  const skill = path.join(root, 'imported-document');
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# Notes');
}
beforeEach(() => {
  root = makeTmpDir('command-sources-');
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
  vi.stubEnv('CODEBUDDY_HOME', path.join(root, 'profile'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTestDir(root);
});

it('checks deferred verifiers, rule commands and mirror mode at execution time', async () => {
  const command = 'echo probe';
  const verify = makeShellVerifier(command, { cwd: root });
  const contract = agenticCodingTaskContractSchema.parse({
    repo: root, task: 'fixture', allowedPaths: ['src'], verification: [command], riskLevel: 'low',
  });
  const mirror = new OpenShellBackend({ mode: 'mirror', workspacePath: root });
  expect(await mirror.isAvailable()).toBe(true);
  const spawn = vi.spyOn(childTimeout, 'spawnTimed');
  install();
  expect(await verify({} as never)).toMatchObject({ verdict: 'NEEDS REVIEW', evidence: denied });
  expect(await runVerificationCommands(contract, 5000, [command])).toMatchObject([{ status: 'blocked', reason: denied }]);
  expect(await executeSensoryAction({ type: 'shell', command }, {})).toMatchObject({ ok: false, detail: denied });
  expect(spawn).not.toHaveBeenCalled();
  expect(await mirror.isAvailable()).toBe(false);
  expect(await mirror.execute(command)).toMatchObject({ success: false, error: denied });
});

it.skipIf(process.platform === 'win32')('keeps ordinary verification and mirror commands working without imports', async () => {
  const command = 'echo probe';
  const verify = makeShellVerifier(command, { cwd: root });
  expect((await verify({} as never)).verdict).toBe('CONFIRMED');
  expect(await executeSensoryAction({ type: 'shell', command }, {})).toMatchObject({ ok: true, detail: 'probe' });
  const mirror = new OpenShellBackend({ mode: 'mirror', workspacePath: root });
  expect(await mirror.execute(command)).toMatchObject({ success: true, output: 'probe\n' });
});

it('refuses Cowork hook previews, native commands and MCP before shell environment discovery', async () => {
  const hooks = new HooksBridge();
  hooks.setWorkspace(root);
  const native = new NativeExecutor();
  await native.initialize({ workspacePath: root } as never);
  install();
  expect(await hooks.test({ type: 'command', command: 'echo probe' })).toMatchObject({ success: false, error: denied });
  await expect(native.executeCommand('echo probe')).rejects.toThrow(/imported skills/);
  const manager = new MCPManager();
  await expect(manager['connectServer']({
    id: 'fixture', name: 'fixture', type: 'stdio', enabled: true, command: process.execPath,
  })).rejects.toThrow(/imported skills/);
});

it('does not execute scripts from configuration or a poll', async () => {
  install();
  const script = 'echo probe';
  expect(await new StatusLineManager({ script }).executeScript()).toBe('');
  expect(await new FileSuggestionProvider({ script }).getSuggestions('q')).toEqual([]);
  expect(await resolveSecretRef('${exec:echo probe}')).toBe('');
  const polls = new PollManager();
  const result = once(polls, 'poll:result');
  try {
    polls.addPoll({ id: 'p', type: 'command', target: script, name: 'p', intervalMs: 60_000, enabled: true });
    expect((await result)[0]).toMatchObject({ error: denied, data: undefined });
  } finally { polls.stopAll(); }
});

it.skipIf(process.platform === 'win32')('skips even an external RTK before normal and streaming shell policy', async () => {
  const marker = path.join(root, 'rtk-started');
  fs.writeFileSync(path.join(root, 'rtk'), '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o755 });
  vi.stubEnv('PATH', root + path.delimiter + process.env.PATH);
  vi.stubEnv('CODEBUDDY_RTK_REWRITE', 'true');
  vi.stubEnv('CODEBUDDY_SANDBOX_BACKEND', 'ssh');
  install();
  const rewrite = vi.spyOn(rtk, 'rewriteCommandWithRtk');
  const tool = new BashTool();
  await tool.execute('echo probe');
  const stream = tool.executeStreaming('echo probe');
  while (!(await stream.next()).done) { /* drain */ }
  expect(rewrite).toHaveBeenCalledTimes(2);
  for (const result of rewrite.mock.results) expect(await result.value).toMatchObject({ reason: 'imported-skills' });
  expect(fs.existsSync(marker)).toBe(false);
});
