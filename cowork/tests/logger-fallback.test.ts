import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const launchDir = process.cwd();
let scratch: string;
let logsDir: string;

describe('logger fallback behavior', () => {
  beforeEach(() => {
    vi.resetModules();
    // Without app.getPath the logger rotates files relative to cwd, even
    // when HOME is isolated. Never let a test rotate the caller's logs.
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-fallback-'));
    logsDir = path.join(scratch, '.cowork-user-data', 'logs');
    vi.spyOn(process, 'cwd').mockReturnValue(scratch);
  });

  afterEach(async () => {
    const logger = await import('../src/main/utils/logger');
    logger.closeLogFile();
    vi.restoreAllMocks();
    await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  });

  it('keeps fallback rotation outside the launch folder', async () => {
    vi.doMock('electron', () => ({ app: {} }));
    const logger = await import('../src/main/utils/logger');
    expect(logger.getLogsDirectory()).not.toBe(path.join(launchDir, '.cowork-user-data', 'logs'));
  });

  it('uses fallback userData path when electron app path API is unavailable', async () => {
    vi.doMock('electron', () => ({
      app: {},
    }));

    const logger = await import('../src/main/utils/logger');

    expect(logger.getLogsDirectory()).toBe(logsDir);

    // Trigger lazy init by writing a log entry
    logger.log('init');
    const logFilePath = logger.getLogFilePath();
    expect(logFilePath).toBeTruthy();
    expect(logFilePath?.startsWith(logsDir)).toBe(true);
    logger.closeLogFile();
  });

  it('recovers when active log file is removed unexpectedly', async () => {
    vi.doMock('electron', () => ({
      app: {},
    }));

    const logger = await import('../src/main/utils/logger');
    // Trigger lazy init by writing a log entry
    logger.log('init');
    const initialLogPath = logger.getLogFilePath();
    expect(initialLogPath).toBeTruthy();

    if (initialLogPath && fs.existsSync(initialLogPath)) {
      fs.unlinkSync(initialLogPath);
    }

    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    expect(() => logger.log('trigger rotate check')).not.toThrow();
    randomSpy.mockRestore();

    const recoveredLogPath = logger.getLogFilePath();
    expect(recoveredLogPath).toBeTruthy();
    expect(recoveredLogPath?.startsWith(logsDir)).toBe(true);
    logger.closeLogFile();
  });

  it('serializes Error objects with message details instead of empty object', async () => {
    vi.doMock('electron', () => ({
      app: {},
    }));

    const logger = await import('../src/main/utils/logger');
    // Trigger lazy init by writing a log entry
    logger.log('init');
    const logFilePath = logger.getLogFilePath();
    expect(logFilePath).toBeTruthy();

    logger.logError('[test] expected-error', new Error('boom logger error'));
    logger.closeLogFile();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const content = fs.readFileSync(logFilePath!, 'utf8');
    expect(content).toContain('[test] expected-error');
    expect(content).toContain('boom logger error');
  });

  it('reopens a fresh log file after closeLogFile is called', async () => {
    vi.doMock('electron', () => ({
      app: {},
    }));

    const logger = await import('../src/main/utils/logger');
    // Trigger lazy init by writing a log entry
    logger.log('init');
    const firstLogPath = logger.getLogFilePath();
    expect(firstLogPath).toBeTruthy();

    logger.closeLogFile();
    logger.log('after close should reopen');

    const secondLogPath = logger.getLogFilePath();
    expect(secondLogPath).toBeTruthy();
    expect(secondLogPath).not.toBe(firstLogPath);
  });

  it('swallows broken pipe errors from console output', async () => {
    vi.doMock('electron', () => ({
      app: {},
    }));

    const logger = await import('../src/main/utils/logger');
    const epipeError = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {
      throw epipeError;
    });

    expect(() => logger.log('stdout closed')).not.toThrow();

    consoleSpy.mockRestore();
    logger.closeLogFile();
  });

});
