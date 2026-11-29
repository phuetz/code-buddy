import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { waitForDaemonReady } from '../../src/daemon/daemon-manager.js';
import type { ChildProcess } from 'node:child_process';

function child() {
  const process = new EventEmitter() as ChildProcess;
  process.kill = vi.fn(() => true);
  return process;
}

describe('detached startup handshake', () => {
  it.each([78, 1])('rejects when the child exits %i', async (code) => {
    const proc = child();
    const result = waitForDaemonReady(proc, 1000);
    proc.emit('exit', code, null);
    await expect(result).rejects.toThrow(code === 78 ? /78.*Refus permanent/ : /1/);
  });
  it('resolves only after readiness', async () => {
    const proc = child();
    const result = waitForDaemonReady(proc, 1000);
    proc.emit('message', { type: 'codebuddy-daemon-ready' });
    await expect(result).resolves.toBeUndefined();
  });
  it('rejects and stops its child on timeout', async () => {
    const proc = child();
    const result = waitForDaemonReady(proc, 5);
    await expect(result).rejects.toThrow(/timed out/i);
    expect(proc.kill).toHaveBeenCalled();
  });
});
