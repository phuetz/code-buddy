import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import { BrowserController, CDPConnection, closeBrowser, getBrowser } from '../../src/browser/controller.js';
import { OCRTool } from '../../src/tools/ocr-tool.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('child_process', async original => ({
  ...await original<typeof import('child_process')>(),
  spawn: vi.fn(),
}));

function browserChild() {
  const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: vi.fn(() => true) });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  return child;
}

let root: string;
beforeEach(() => {
  root = makeTmpDir('launch-recovery-');
  vi.stubEnv('CODEBUDDY_HOME', path.join(root, 'profile'));
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
  fs.mkdirSync(path.join(root, 'imported-document'));
});

afterEach(async () => {
  await closeBrowser();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTestDir(root);
});

function withdraw() {
  fs.renameSync(path.join(root, 'imported-document'), path.join(root, 'withdrawn'));
}

it('retries browser startup after refusal and shares the successful launch', async () => {
  const launch = vi.spyOn(BrowserController.prototype, 'launch').mockResolvedValue();
  await expect(getBrowser()).rejects.toThrow(/imported skills/);
  expect(launch).not.toHaveBeenCalled();
  withdraw();
  const [first, second] = await Promise.all([getBrowser(), getBrowser()]);
  expect(launch).toHaveBeenCalledOnce();
  expect(first).toBe(second);
});

it('does not publish an uninitialized browser after launch fails', async () => {
  withdraw();
  const launch = vi.spyOn(BrowserController.prototype, 'launch')
    .mockRejectedValueOnce(new Error('startup failed')).mockResolvedValue();
  await expect(getBrowser()).rejects.toThrow('startup failed');
  await getBrowser();
  expect(launch).toHaveBeenCalledTimes(2);
});

it('keeps a temporary host refusal separate from Tesseract availability', async () => {
  const probe = vi.fn();
  const tool = new OCRTool({ execSync: probe });
  expect(await tool['checkTesseract']()).toBe(false);
  expect(probe).not.toHaveBeenCalled();
  withdraw();
  expect(await tool['checkTesseract']()).toBe(true);
  expect(await tool['checkTesseract']()).toBe(true);
  expect(probe).toHaveBeenCalledOnce();
  fs.mkdirSync(path.join(root, 'imported-document'));
  expect(await tool['checkTesseract']()).toBe(false);
});

it('detaches a slow close from the next shared browser', async () => {
  withdraw();
  const launch = vi.spyOn(BrowserController.prototype, 'launch').mockResolvedValue();
  const first = await getBrowser();
  const gate = Promise.withResolvers<void>();
  vi.spyOn(first, 'close').mockReturnValueOnce(gate.promise);
  const closed = closeBrowser();
  const next = getBrowser();
  await new Promise(resolve => setImmediate(resolve));
  expect.soft(launch).toHaveBeenCalledOnce();
  gate.resolve();
  await closed;
  expect(await next).not.toBe(first);
  expect(await getBrowser()).toBe(await next);
  expect(launch).toHaveBeenCalledTimes(2);
});

it('collects a failed launch without clearing a newer launch or rejecting close', async () => {
  withdraw();
  const gate = Promise.withResolvers<void>();
  const launch = vi.spyOn(BrowserController.prototype, 'launch')
    .mockReturnValueOnce(gate.promise).mockResolvedValue();
  const first = getBrowser();
  const closing = closeBrowser();
  const next = getBrowser();
  gate.reject(new Error('startup failed'));
  const [old, closed, fresh] = await Promise.allSettled([first, closing, next]);
  expect(old.status).toBe('rejected');
  expect(closed.status).toBe('fulfilled');
  expect(fresh).toEqual({ status: 'fulfilled', value: await getBrowser() });
  expect(launch).toHaveBeenCalledTimes(2);
});

it.each(['timeout', 'exit', 'error', 'endpoint'])('releases all browser startup listeners on %s', async event => {
  vi.useFakeTimers();
  try {
    const browser = new BrowserController({ timeout: 100 });
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: vi.fn(() => true) });
    browser['process'] = child as unknown as ChildProcess;
    const pending = browser['getWSEndpoint']();
    if (event === 'timeout') vi.advanceTimersByTime(101);
    if (event === 'exit') {
      child.emit('exit', 7);
      await browser.close();
      expect(child.kill).toHaveBeenCalledOnce();
    }
    if (event === 'error') child.emit('error', new Error('startup error'));
    if (event === 'endpoint') {
      child.stderr.emit('data', Buffer.from('DevTools listening on ws://fixture'));
      await expect(pending).resolves.toBe('ws://fixture');
    } else await expect(pending).rejects.toThrow(/Timeout|exited with code 7|startup error/);
    expect(child.stderr.listenerCount('data')).toBe(0);
    expect(child.listenerCount('exit')).toBe(0);
    expect(child.listenerCount('error')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('waits for the same shutdown on concurrent closeBrowser calls', async () => {
  withdraw();
  vi.spyOn(BrowserController.prototype, 'launch').mockResolvedValue();
  const first = await getBrowser();
  const gate = Promise.withResolvers<void>();
  const close = vi.spyOn(first, 'close').mockReturnValueOnce(gate.promise);
  const completed = vi.fn();
  const both = Promise.all([closeBrowser(), closeBrowser().then(completed)]);
  await new Promise(resolve => setImmediate(resolve));
  try {
    expect(completed).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  } finally { gate.resolve(); await both; }
});

it('forgets a directly closed shared browser', async () => {
  withdraw();
  vi.spyOn(BrowserController.prototype, 'launch').mockResolvedValue();
  const first = await getBrowser();
  await first.close();
  expect(await getBrowser()).not.toBe(first);
});

it('reaps the child and reopens the browser when CDP disconnect throws', async () => {
  withdraw();
  const child = browserChild();
  vi.spyOn(CDPConnection.prototype, 'connect').mockResolvedValue();
  const pending = getBrowser();
  child.stderr.emit('data', Buffer.from('DevTools listening on ws://fixture'));
  const first = await pending;
  const disconnect = vi.spyOn(CDPConnection.prototype, 'disconnect').mockImplementationOnce(() => {
    throw new Error('disconnect failed');
  });
  const launch = vi.spyOn(BrowserController.prototype, 'launch').mockResolvedValue();
  const [closed, next] = await Promise.all([closeBrowser(), getBrowser()]);
  expect(disconnect).toHaveBeenCalledOnce();
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
  expect(first.isConnected()).toBe(false);
  expect(closed).toBeUndefined();
  expect(next).not.toBe(first);
  expect(await getBrowser()).toBe(next);
  expect(launch).toHaveBeenCalledOnce();
});

it('preserves the original startup error when CDP disconnect throws', async () => {
  withdraw();
  const child = browserChild();
  const startup = new Error('connect failed');
  vi.spyOn(CDPConnection.prototype, 'connect').mockRejectedValueOnce(startup);
  const disconnect = vi.spyOn(CDPConnection.prototype, 'disconnect').mockImplementationOnce(() => {
    throw new Error('disconnect failed');
  });
  const pending = getBrowser();
  child.stderr.emit('data', Buffer.from('DevTools listening on ws://fixture'));
  await expect(pending).rejects.toBe(startup);
  expect(disconnect).toHaveBeenCalledOnce();
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
});

it('keeps a close listener failure with the caller that requested shutdown', async () => {
  withdraw();
  vi.spyOn(BrowserController.prototype, 'launch').mockResolvedValue();
  const first = await getBrowser();
  first.once('close', () => { throw new Error('listener failed'); });
  const closing = closeBrowser();
  const next = getBrowser();
  await Promise.all([
    expect(closing).rejects.toThrow('listener failed'),
    expect(next).resolves.not.toBe(first),
  ]);
});

it('preserves a startup failure even when a close listener throws', async () => {
  withdraw();
  const startup = new Error('startup failed');
  vi.spyOn(BrowserController.prototype, 'launch').mockImplementationOnce(async function (this: BrowserController) {
    this.once('close', () => { throw new Error('listener failed'); });
    throw startup;
  });
  await expect(getBrowser()).rejects.toBe(startup);
});

it.each(['endpoint', 'connect'])('interrupts a pending browser %s before the startup timeout', async phase => {
  withdraw();
  const child = browserChild();
  const gate = Promise.withResolvers<void>();
  const connect = vi.spyOn(CDPConnection.prototype, 'connect').mockReturnValue(gate.promise);
  const settled = vi.fn();
  const pending = Promise.allSettled([getBrowser()]).then(result => { settled(); return result; });
  if (phase === 'connect') {
    child.stderr.emit('data', Buffer.from('DevTools listening on ws://fixture'));
    await new Promise(resolve => setImmediate(resolve));
    expect(connect).toHaveBeenCalledOnce();
  }
  const done = vi.fn();
  const closing = closeBrowser().then(done);
  await new Promise(resolve => setImmediate(resolve));
  try {
    expect.soft(child.kill).toHaveBeenCalledOnce();
    expect.soft(done).toHaveBeenCalledOnce();
    expect.soft(settled).toHaveBeenCalledOnce();
    expect.soft(child.stderr.listenerCount('data')).toBe(0);
  } finally {
    child.emit('exit', 0);
    gate.resolve();
    await closing;
  }
  expect((await pending)[0]?.status).toBe('rejected');
  expect(child.kill).toHaveBeenCalledOnce();
});

it('prevents a late CDP connection on direct close after endpoint discovery', async () => {
  withdraw();
  const browser = new BrowserController();
  const child = browserChild();
  const connect = vi.spyOn(CDPConnection.prototype, 'connect').mockResolvedValue();
  const pending = Promise.allSettled([browser.launch()]);
  child.stderr.emit('data', Buffer.from('DevTools listening on ws://fixture'));
  await browser.close();
  expect((await pending)[0]?.status).toBe('rejected');
  expect(connect).not.toHaveBeenCalled();
  expect(browser.isConnected()).toBe(false);
});

it('handles late process errors until the browser child closes', async () => {
  withdraw();
  vi.useFakeTimers();
  const browser = new BrowserController({ timeout: 100 });
  try {
    const child = browserChild();
    const pending = browser.launch();
    vi.advanceTimersByTime(101);
    await expect(pending).rejects.toThrow(/Timeout/);
    expect(() => child.emit('error', new Error('late error'))).not.toThrow();
    child.emit('close', 1);
    expect(child.listenerCount('error')).toBe(0);
  } finally { await browser.close(); vi.useRealTimers(); }
});

// Windows has no POSIX SIGTERM handler. No Chrome or socket is needed.
it.skipIf(process.platform === 'win32')('stops a stubborn browser child before reopening its profile', async () => {
  withdraw();
  const launch = vi.spyOn(BrowserController.prototype, 'launch').mockResolvedValue();
  const browser = await getBrowser();
  const { spawn: start } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const child = start(process.execPath, ['-e',
    "process.on('SIGTERM', () => {}); setTimeout(() => {}, 2000); console.log('ready')"]);
  browser['process'] = child;
  await once(child.stdout, 'data');
  const done = vi.fn();
  const closing = browser.close().then(done);
  const next = getBrowser();
  await new Promise(resolve => setImmediate(resolve));
  expect.soft(done).not.toHaveBeenCalled();
  expect.soft(launch).toHaveBeenCalledOnce();
  await closing;
  expect(child.signalCode).toBe('SIGKILL');
  expect(await next).not.toBe(browser);
});
