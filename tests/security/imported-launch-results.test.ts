import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AutoLintManager } from '../../src/testing/auto-lint.js';
import { AutoTestManager } from '../../src/testing/auto-test.js';
import { runInteractiveShell } from '../../src/ui/interactive-shell-handoff.js';
import { TestRunnerBridge } from '../../cowork/src/main/testing/test-runner-bridge.js';
import { ToolExecutor } from '../../cowork/src/main/tools/tool-executor.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const store = vi.hoisted(() => ({
  initialize: vi.fn(),
  startRun: vi.fn(() => 'audit'), emit: vi.fn(), endRun: vi.fn(),
}));
vi.mock('../../cowork/src/main/utils/core-loader.js', () => ({
  loadCoreModule: async (name: string) => name.endsWith('run-store.js')
    ? { RunStore: { getInstance: () => store } }
    : name === 'testing/auto-test.js' && store.initialize.getMockImplementation()
      ? { initializeAutoTest: store.initialize } : null,
}));
vi.mock('../../cowork/src/main/utils/logger.js', () => ({ log: vi.fn(), logWarn: vi.fn() }));

let root: string;
const denied = expect.stringMatching(/imported skills/);
const failed = { success: false, failed: 1, total: 1, tests: [{ status: 'failed', error: denied }] };

function install() {
  fs.mkdirSync(path.join(root, 'imported-document'));
}

beforeEach(() => {
  root = makeTmpDir('launch-results-');
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
  vi.stubEnv('CODEBUDDY_HOME', path.join(root, 'profile'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    scripts: { test: 'echo probe' }, devDependencies: { vitest: '1' },
  }));
});

afterEach(() => {
  store.initialize.mockReset();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  removeTestDir(root);
});

it.each(['executeCommand', 'bash'])('refuses %s before writing a PowerShell script', async method => {
  install();
  const executor = new ToolExecutor({ getMounts: () => [{ real: root }] } as never);
  const context = { sessionId: 'session', cwd: root };
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(key, root);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    if (method === 'executeCommand') {
      await expect(executor.executeCommand('session', 'echo probe', root)).rejects.toThrow(/imported skills/);
    } else {
      await expect(executor.execute('bash', { command: 'echo probe' }, context as never))
        .resolves.toMatchObject({ success: false, error: denied });
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
  expect(fs.readdirSync(root).filter(name => /^oc-exec-.*\.ps1$/.test(name))).toEqual([]);
});

it.each(['catalog', 'fallback'])('returns a failed %s result without opening an audit or starting the UI', async mode => {
  install();
  const bridge = new TestRunnerBridge();
  bridge.setWorkspace(root);
  const start = vi.fn();
  const complete = vi.fn();
  bridge.on('test.start', start).on('test.complete', complete);
  const result = mode === 'catalog' ? await bridge.runCatalogItem(bridge.getCatalog()[0]!.id) : await bridge.run();
  expect(result).toMatchObject(failed);
  expect(store.startRun).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(complete).toHaveBeenCalledExactlyOnceWith(result);
  expect(bridge.getState()).toMatchObject({ lastResult: result, isRunning: false });
});

it('closes the audit and completes the UI if an import arrives during startup', async () => {
  const bridge = new TestRunnerBridge();
  bridge.setWorkspace(root);
  const complete = vi.fn();
  bridge.on('test.start', install).on('test.complete', complete);
  const result = await bridge.runCatalogItem(bridge.getCatalog()[0]!.id);
  expect(result).toMatchObject(failed);
  expect(store.endRun).toHaveBeenCalledExactlyOnceWith('audit', 'failed');
  expect(complete).toHaveBeenCalledExactlyOnceWith(result);
  expect(bridge.getState().isRunning).toBe(false);
});

it('completes lint with a diagnostic on refusal', async () => {
  fs.writeFileSync(path.join(root, 'eslint.config.js'), '');
  const manager = new AutoLintManager(root);
  const complete = vi.fn();
  manager.on('lint:start', install).on('lint:complete', complete);
  const result = await manager.lintFile('index.ts');
  expect(result).toMatchObject({ success: false, errors: [{ rule: 'linter-error', message: denied }] });
  expect(complete).toHaveBeenCalledExactlyOnceWith({ file: 'index.ts', result });
});

it.each(['all', 'files'])('completes automatic tests (%s) with a failed test on refusal', async mode => {
  const manager = new AutoTestManager(root);
  const complete = vi.fn();
  manager.on('test:start', install).on('test:complete', complete);
  const result = mode === 'all' ? await manager.runAllTests() : await manager.runTestFiles(['index.test.ts']);
  expect(result).toMatchObject(failed);
  expect(complete).toHaveBeenCalledExactlyOnceWith(result);
  expect(manager.getLastResults()).toBe(result);
});

it('returns a ToolResult before changing terminal state', async () => {
  install();
  const stdin = { isTTY: true, isRaw: true, isPaused: () => false, pause: vi.fn(), resume: vi.fn(), setRawMode: vi.fn() };
  await expect(runInteractiveShell('echo probe', stdin, { isTTY: true }))
    .resolves.toMatchObject({ success: false, error: denied });
  expect(stdin.pause).not.toHaveBeenCalled();
  expect(stdin.setRawMode).not.toHaveBeenCalled();
  expect(stdin.resume).not.toHaveBeenCalled();
});

it('refuses before test.start with the core manager loaded', async () => {
  install();
  const manager = new AutoTestManager(root);
  store.initialize.mockReturnValue(manager);
  const run = vi.spyOn(manager, 'runAllTests');
  const bridge = new TestRunnerBridge();
  bridge.setWorkspace(root);
  const start = vi.fn();
  const complete = vi.fn();
  bridge.on('test.start', start).on('test.complete', complete);
  const result = await bridge.run();
  expect(store.initialize).toHaveBeenCalledWith(root);
  expect(result).toMatchObject(failed);
  expect(start).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(store.startRun).not.toHaveBeenCalled();
  expect(complete).toHaveBeenCalledExactlyOnceWith(result);
  expect(bridge.getState()).toMatchObject({ lastResult: result, isRunning: false });
});

it('starts with the core manager mock unconfigured', () => {
  expect(store.initialize.getMockImplementation()).toBeUndefined();
});
