import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';

const browser = vi.hoisted(() => ({ launch: vi.fn(), executablePath: vi.fn() }));

vi.mock('playwright', () => ({ chromium: browser }));
vi.mock('node:http', () => ({
  createServer: () => ({
    listen: (_port: number, _host: string, callback: () => void) => callback(),
    address: () => ({ port: 12345 }),
    close: (callback: () => void) => callback(),
  }),
}));
vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    spawn: () => {
      const child = Object.assign(new EventEmitter(), {
        stdio: [null, null, new EventEmitter(), new EventEmitter()],
        kill: () => { queueMicrotask(() => child.emit('exit', 0)); return true; },
      });
      queueMicrotask(() => child.stdio[3]?.emit('data', '99\n'));
      return child;
    },
  };
});

describe('mobile render browser portability', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv('CODEBUDDY_QUESTIONS_QA_DIR', 'fixture-output');
    browser.executablePath.mockReturnValue(join(homedir(), 'managed-browser', 'chrome'));
    browser.launch.mockRejectedValue(new Error('stop-at-browser-launch'));
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, ''])('uses the Playwright browser when override is %s', async (override) => {
    vi.stubEnv('CODEBUDDY_QA_CHROMIUM', override);
    await expect(import('./mobile-render.mjs')).rejects.toThrow('stop-at-browser-launch');
    expect(browser.launch.mock.calls[0]?.[0].executablePath).toBe(join(homedir(), 'managed-browser', 'chrome'));
  });

  it('preserves an explicit browser override', async () => {
    const executablePath = join(homedir(), 'custom-browser', 'chrome');
    vi.stubEnv('CODEBUDDY_QA_CHROMIUM', executablePath);
    await expect(import('./mobile-render.mjs')).rejects.toThrow('stop-at-browser-launch');
    expect(browser.launch.mock.calls[0]?.[0].executablePath).toBe(executablePath);
  });
});
