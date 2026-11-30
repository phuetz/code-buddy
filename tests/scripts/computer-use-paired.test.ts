import { it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

it('forwards isolated endpoints and records an interrupted run without a normal-run failure', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cb-cu-paired-test-'));
  const argv = process.argv;
  const exitCode = process.exitCode;
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const listeners = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  let announceSpawn!: () => void;
  const spawned = new Promise<void>(resolve => { announceSpawn = resolve; });
  const child = Object.assign(new EventEmitter(), {
    kill: vi.fn(() => { queueMicrotask(() => child.emit('close', 130, null)); return true; }),
  });
  spawnMock.mockImplementation(() => { announceSpawn(); return child; });
  process.argv = ['node', 'computer-use-paired.mjs', '--baseline', directory, '--artifacts', directory, '--home', join(directory, 'home'),
    '--base-url', 'http://127.0.0.1:11439', '--cowork-base-url', 'http://127.0.0.1:11440',
    '--pilot-config', join(directory, 'pilot.toml')];
  try {
    const finished = import('../../scripts/qa/computer-use-paired.mjs').then(
      () => ({ error: null }), error => ({ error }),
    );
    await spawned;
    const handler = process.listeners('SIGTERM').find(listener => !listeners.get('SIGTERM')!.has(listener));
    expect(handler).toBeDefined();
    handler!();
    expect((await finished).error).toBeNull();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(130);
    const manifest = JSON.parse(readFileSync(join(directory, 'paired-manifest.json'), 'utf8'));
    expect(manifest.runs).toHaveLength(1);
    expect(manifest.runs[0]).toMatchObject({ name: 'A1', code: 130 });
    expect(manifest.runs[0].finished).toEqual(expect.any(String));
    const childArgs = spawnMock.mock.calls[0][1] as string[];
    for (const [flag, value] of [
      ['--base-url', 'http://127.0.0.1:11439'],
      ['--cowork-base-url', 'http://127.0.0.1:11440'],
      ['--pilot-config', join(directory, 'pilot.toml')],
    ] as const) {
      expect(childArgs.slice(childArgs.indexOf(flag), childArgs.indexOf(flag) + 2)).toEqual([flag, value]);
    }
  } finally {
    for (const signal of signals) {
      for (const listener of process.listeners(signal)) {
        if (!listeners.get(signal)!.has(listener)) process.removeListener(signal, listener);
      }
    }
    process.argv = argv;
    process.exitCode = exitCode;
    output.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});
