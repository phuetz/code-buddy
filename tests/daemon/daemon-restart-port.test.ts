/**
 * `buddy daemon restart` and `buddy daemon status` run in a new CLI process:
 * what the running daemon was started with must be read from disk.
 * The daemon here is a real detached process, with a stand-in entry script.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DaemonManager } from '../../src/daemon/daemon-manager.js';

describe('DaemonManager across CLI processes', () => {
  let dir: string;
  let argsFile: string;
  let originalEntry: string | undefined;

  const newCli = (port?: number) =>
    new DaemonManager({
      pidFile: path.join(dir, 'daemon.pid'),
      logFile: path.join(dir, 'daemon.log'),
      startupTimeoutMs: 20_000,
      ...(port ? { port } : {}),
    });

  const startedPorts = async () =>
    (await fs.readFile(argsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as string[]).at(-1));

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-restart-'));
    argsFile = path.join(dir, 'args.jsonl');
    const entry = path.join(dir, 'entry.cjs');
    await fs.writeFile(
      entry,
      `require('node:fs').appendFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.send({ type: 'codebuddy-daemon-ready' });
setInterval(() => {}, 1000);
`
    );
    originalEntry = process.argv[1];
    process.argv[1] = entry;
  });

  afterEach(async () => {
    process.argv[1] = originalEntry as string;
    await newCli()
      .stop()
      .catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('restarts on the port of the running daemon, not on the default one', async () => {
    await newCli(4567).start(true);

    await newCli().restart();

    expect(await startedPorts()).toEqual(['4567', '4567']);
  }, 60_000);

  it('lets an explicit port win on restart', async () => {
    await newCli(4567).start(true);

    await newCli().restart({ port: 4568 });

    expect(await startedPorts()).toEqual(['4567', '4568']);
  }, 60_000);

  it.each([Number.NaN, 0, -1, 65536, 3.5])(
    'refuses port %s before stopping the running daemon',
    async (port) => {
      await newCli(4567).start(true);
      const pid = await newCli().readPid();

      await expect(newCli().restart({ port })).rejects.toThrow(/invalid daemon port/i);

      expect(await newCli().readPid()).toBe(pid);
      expect((await newCli().status()).running).toBe(true);
      expect(await startedPorts()).toEqual(['4567']);
    },
    60_000
  );

  it('reports when the running daemon was started', async () => {
    const before = Date.now();
    await newCli(4567).start(true);

    const status = await newCli().status();

    expect(status.running).toBe(true);
    expect(status.startedAt?.getTime()).toBeGreaterThanOrEqual(before);
    expect(status.uptime).toBeGreaterThanOrEqual(0);
  }, 60_000);

  it('ignores the record of another daemon', async () => {
    await fs.writeFile(path.join(dir, 'daemon.pid'), String(process.pid));
    await fs.writeFile(
      path.join(dir, 'daemon.pid.state.json'),
      JSON.stringify({ pid: process.pid + 1, port: 4999, startedAt: new Date().toISOString() })
    );

    const status = await newCli().status();
    await fs.rm(path.join(dir, 'daemon.pid'));

    expect(status.startedAt).toBeUndefined();
  });
});
