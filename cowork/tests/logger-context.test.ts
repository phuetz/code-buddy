import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Per-test isolated userData directory.  Providing a unique directory via the
 * electron mock accomplishes two things:
 *
 *   1. Prevents cross-worker file-deletion races: when the full suite runs,
 *      multiple worker threads share the same default .cowork-user-data/logs
 *      directory.  cleanupOldLogs() in one worker can delete a log file that
 *      another worker is still trying to read, causing ENOENT failures.
 *
 *   2. Keeps test artefacts self-contained so they can be cleaned up in
 *      afterEach regardless of whether the test passed or failed.
 */
let testUserDataDir: string = '';

// Capture the stream through the same module specifier used by the logger.
// Spying on node:fs does not intercept the logger's separate fs namespace.
let capturedWriteStream: fs.WriteStream | null = null;

async function getLogContent(logger: typeof import('../src/main/utils/logger')): Promise<string> {
  const logFilePath = logger.getLogFilePath();
  expect(logFilePath).toBeTruthy();
  const stream = capturedWriteStream;
  if (!stream) throw new Error('The log flush must wait for the actual write stream');
  const flushed = finished(stream);
  logger.closeLogFile();
  await flushed;
  return fs.readFileSync(logFilePath!, 'utf8');
}

describe('logger context (AsyncLocalStorage)', () => {
  beforeEach(() => {
    // Create a unique temporary directory for this test's log files.
    // This prevents cleanupOldLogs() from one parallel worker deleting files
    // that another worker is still reading (the root cause of cross-worker
    // ENOENT flakiness in a full `npm run test` run).
    testUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-test-logger-'));

    vi.resetModules();
    vi.restoreAllMocks();

    // Provide a real app.getPath so the logger writes to our isolated temp dir.
    vi.doMock('electron', () => ({
      app: {
        getPath: (_name: string) => testUserDataDir,
        getVersion: () => 'test',
      },
    }));

    capturedWriteStream = null;
    vi.doMock('fs', async () => {
      const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
      return {
        ...actualFs,
        createWriteStream: (...args: Parameters<typeof fs.createWriteStream>) => {
          const stream = actualFs.createWriteStream(...args);
          capturedWriteStream = stream;
          return stream;
        },
      };
    });
  });

  afterEach(async () => {
    const logger = await import('../src/main/utils/logger');
    const stream = capturedWriteStream;
    const flushed = stream ? finished(stream) : Promise.resolve();
    logger.closeLogFile();
    await flushed;
    capturedWriteStream = null;
    vi.doUnmock('fs');
    vi.restoreAllMocks();
    fs.rmSync(testUserDataDir, { recursive: true, force: true });
  });

  it('runWithLogContext propagates sessionId and traceId to logCtx output', async () => {
    const logger = await import('../src/main/utils/logger');

    logger.runWithLogContext(
      { sessionId: 'test-session-1234', traceId: 'abc12345' },
      () => {
        logger.logCtx('[Test] context aware log');
      }
    );

    const content = await getLogContent(logger);
    expect(content).toContain('[sid:test-ses]');
    expect(content).toContain('[tid:abc12345]');
    expect(content).toContain('[Test] context aware log');
  });

  it('logCtx without context produces no sid/tid prefix', async () => {
    const logger = await import('../src/main/utils/logger');

    // Log outside of runWithLogContext
    logger.logCtx('[Test] no context log');

    const content = await getLogContent(logger);
    expect(content).toContain('[Test] no context log');
    expect(content).not.toContain('[sid:');
    expect(content).not.toContain('[tid:');
  });

  it('nested runWithLogContext overrides parent context', async () => {
    const logger = await import('../src/main/utils/logger');

    logger.runWithLogContext(
      { sessionId: 'outer-session-id00', traceId: 'outer000' },
      () => {
        logger.logCtx('[Test] outer log');
        logger.runWithLogContext(
          { sessionId: 'inner-session-id00', traceId: 'inner000' },
          () => {
            logger.logCtx('[Test] inner log');
          }
        );
        logger.logCtx('[Test] outer again');
      }
    );

    const content = await getLogContent(logger);
    const lines = content.split('\n');

    const outerLine = lines.find((l) => l.includes('[Test] outer log'));
    expect(outerLine).toContain('[sid:outer-se]');
    expect(outerLine).toContain('[tid:outer000]');

    const innerLine = lines.find((l) => l.includes('[Test] inner log'));
    expect(innerLine).toContain('[sid:inner-se]');
    expect(innerLine).toContain('[tid:inner000]');

    const outerAgainLine = lines.find((l) => l.includes('[Test] outer again'));
    expect(outerAgainLine).toContain('[sid:outer-se]');
    expect(outerAgainLine).toContain('[tid:outer000]');
  });

  it('logCtxWarn and logCtxError include context prefix in file', async () => {
    const logger = await import('../src/main/utils/logger');

    logger.runWithLogContext(
      { sessionId: 'warn-error-sess', traceId: 'we123456' },
      () => {
        logger.logCtxWarn('[Test] warning message');
        logger.logCtxError('[Test] error message');
      }
    );

    const content = await getLogContent(logger);
    expect(content).toContain('[WARN]');
    expect(content).toContain('[Test] warning message');
    expect(content).toContain('[ERROR]');
    expect(content).toContain('[Test] error message');

    const warnLine = content.split('\n').find((l) => l.includes('[Test] warning message'));
    expect(warnLine).toContain('[sid:warn-err]');
    const errorLine = content.split('\n').find((l) => l.includes('[Test] error message'));
    expect(errorLine).toContain('[sid:warn-err]');
  });

  it('logTiming includes elapsed time and context prefix', async () => {
    const logger = await import('../src/main/utils/logger');

    const startTime = Date.now() - 42;

    logger.runWithLogContext(
      { sessionId: 'timing-session0', traceId: 'tim12345' },
      () => {
        logger.logTiming('test-operation', startTime);
      }
    );

    const content = await getLogContent(logger);
    expect(content).toContain('[TIMING] test-operation:');
    expect(content).toContain('ms');
    const timingLine = content.split('\n').find((l) => l.includes('[TIMING]'));
    expect(timingLine).toContain('[sid:timing-s]');
    expect(timingLine).toContain('[tid:tim12345]');
  });

  it('generateTraceId returns 8-character hex string', async () => {
    const logger = await import('../src/main/utils/logger');
    const traceId = logger.generateTraceId();
    expect(traceId).toHaveLength(8);
    expect(traceId).toMatch(/^[0-9a-f]{8}$/);
    logger.closeLogFile();
  });

  it('original log/logError still work inside and outside context', async () => {
    const logger = await import('../src/main/utils/logger');

    logger.runWithLogContext(
      { sessionId: 'compat-session0', traceId: 'compat00' },
      () => {
        logger.log('[Test] original log inside context');
      }
    );
    logger.log('[Test] original log outside context');

    const content = await getLogContent(logger);
    expect(content).toContain('[Test] original log inside context');
    expect(content).toContain('[Test] original log outside context');
  });

  it('async context propagation works across await boundaries', async () => {
    const logger = await import('../src/main/utils/logger');

    await logger.runWithLogContext(
      { sessionId: 'async-session00', traceId: 'async000' },
      async () => {
        logger.logCtx('[Test] before await');
        await new Promise((resolve) => setTimeout(resolve, 10));
        logger.logCtx('[Test] after await');
      }
    );

    const content = await getLogContent(logger);
    const beforeLine = content.split('\n').find((l) => l.includes('[Test] before await'));
    const afterLine = content.split('\n').find((l) => l.includes('[Test] after await'));
    expect(beforeLine).toContain('[sid:async-se]');
    expect(afterLine).toContain('[sid:async-se]');
  });
});
