import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { registerSpecNextIpcHandlers } from '../src/main/ipc/spec-next-ipc';

const mocks = vi.hoisted(() => ({ handle: vi.fn(), spawn: vi.fn(), logError: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: { handle: mocks.handle } }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../src/main/utils/core-loader', () => ({ resolveCoreEntry: () => 'core.js' }));
vi.mock('../src/main/utils/logger', () => ({ logError: mocks.logError }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function launch() {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  mocks.spawn.mockReturnValue(child);
  registerSpecNextIpcHandlers({
    getActiveId: () => null, getActive: () => ({ workspacePath: process.cwd() }),
  } as never);
  const response = mocks.handle.mock.calls[0]![1]({}, { dryRun: true });
  return { child, response };
}

it('passes only the Studio environment plus Electron node mode', async () => {
  vi.stubEnv('SPEC_PRIVATE_SETTING', randomUUID());
  const { child, response } = launch();
  child.emit('close', 0);
  expect((await response).ok).toBe(true);
  const env = mocks.spawn.mock.calls[0]![2].env;
  expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
  expect(env.PATH ?? env.Path).toBeTruthy();
  expect('SPEC_PRIVATE_SETTING' in env).toBe(false);
});

it.each(['close', 'error'])('masks buffered output and errors on %s', async event => {
  const marker = randomUUID();
  const { child, response } = launch();
  child.stdout.emit('data', Buffer.from('progress Bear'));
  child.stdout.emit('data', Buffer.from('er ' + marker));
  child.stderr.emit('data', Buffer.from('warning Bearer ' + marker));
  child.emit(event, event === 'close' ? 1 : new Error('failure Bearer ' + marker));
  const result = await response;
  expect(JSON.stringify(result).includes(marker)).toBe(false);
  expect(result.stdout).toContain('progress');
  expect(result.stderr).toContain('warning');
  expect(result.ok).toBe(false);
});
