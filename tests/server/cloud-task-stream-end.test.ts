import express from 'express';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';

const runner = Object.assign(new EventEmitter(), {
  events: [] as Array<{ taskId: string; type: string; data: Record<string, unknown> }>,
  status: 'running',
  async getTaskStatus() { return { status: this.status }; },
  getProgressEvents(_id: string, since = 0) { return this.events.slice(since); },
});
vi.mock('../../src/cloud/cloud-agent-runner.js', () => ({ getCloudAgentRunner: () => runner }));

describe('cloud task event stream', () => {
  async function read(during?: () => void): Promise<string> {
    const { createCloudTaskRoutes } = await import('../../src/server/routes/cloud-tasks.js');
    const app = express();
    app.use(createCloudTaskRoutes());
    const server = app.listen(0, '127.0.0.1');
    await new Promise((ready) => server.once('listening', ready));
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/t1/stream`,
        { signal: AbortSignal.timeout(3000) });
      during?.();
      return await response.text();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }
  const event = (type: string, data = {}) => ({ taskId: 't1', type, data });

  it.each([
    ['already completed', 'completed', [event('completed')]],
    ['already failed, without events', 'failed', []],
  ])('ends for a task %s', async (_label, status, events) => {
    runner.status = status;
    runner.events = events;
    expect(await read()).toContain('[DONE]');
    expect(runner.listenerCount('progress')).toBe(0);
  });

  it('ends and lets go of the runner when the task is cancelled', async () => {
    runner.status = 'running';
    runner.events = [];
    const text = await read(() => {
      runner.events.push(event('status_change', { status: 'cancelled' }));
      runner.emit('progress', { taskId: 't1' });
    });
    expect(text).toContain('[DONE]');
    expect(runner.listenerCount('progress')).toBe(0);
  });
});
