/**
 * `--port` of `buddy daemon start|restart` is checked before anything is
 * stopped, started or installed.
 */
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDaemonCommands } from '../../src/commands/cli/daemon-commands.js';

const manager = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  restart: vi.fn(async () => {}),
  status: vi.fn(async () => ({ running: true, pid: 1, services: [], restartCount: 0 })),
}));
const install = vi.hoisted(() => vi.fn(async () => ({ success: true, platform: 'x', servicePath: 'y' })));

vi.mock('../../src/daemon/index.js', () => ({ getDaemonManager: () => manager }));
vi.mock('../../src/daemon/service-installer.js', () => ({
  getServiceInstaller: () => ({ install }),
}));

describe('buddy daemon --port', () => {
  let errors: string[];

  const run = async (...args: string[]) => {
    const program = new Command().exitOverride();
    registerDaemonCommands(program);
    await program.parseAsync(['daemon', ...args], { from: 'user' });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    errors = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...parts) => void errors.push(parts.join(' ')));
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
  });

  afterEach(() => vi.restoreAllMocks());

  describe.each([['abc'], ['0'], ['65536'], ['3000abc'], ['3.5'], ['']])('%j', (value) => {
    it.each([
      ['restart', []],
      ['start', []],
      ['start', ['--foreground']],
      ['start', ['--install-daemon']],
    ])('is refused by %s %j', async (verb, flags) => {
      await expect(run(verb, '--port', value, ...flags)).rejects.toThrow('exit 1');

      expect(errors.join('\n')).toMatch(/invalid daemon port/i);
      expect(manager.restart).not.toHaveBeenCalled();
      expect(manager.start).not.toHaveBeenCalled();
      expect(install).not.toHaveBeenCalled();
    });
  });

  it('passes a valid port to restart, and none when the option is absent', async () => {
    await run('restart', '--port', '65535');
    await run('restart');

    expect(manager.restart.mock.calls).toEqual([[{ port: 65535 }], [{}]]);
  });
});
