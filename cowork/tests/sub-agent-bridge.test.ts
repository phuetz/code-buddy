import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { SubAgentBridge } from '../src/main/agent/sub-agent-bridge';
import { registerSubAgentIpcHandlers } from '../src/main/ipc/subagent-ipc';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => Promise<unknown>>());
vi.mock('electron', () => ({ ipcMain: { handle: handlers.set.bind(handlers) } }));
vi.mock('../src/main/utils/logger', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }));
vi.mock('../src/main/utils/core-loader', () => ({ loadCoreModule: async () => core }));

const agentEvents = new EventEmitter();
const thread = { id: 'a', nickname: 'demo', status: 'running', createdAt: new Date(0) };
const core = {
  agentEvents,
  spawnAgent: () => thread,
  closeAgent: () => {
    agentEvents.emit('close', { ...thread, status: 'closed' });
    return true;
  },
  resumeAgent: () => {
    agentEvents.emit('resume', thread);
    return true;
  },
};

it('routes synchronous resume and completion from the core to the original IPC session', async () => {
  const send = vi.fn();
  const bridge = new SubAgentBridge(send);
  await bridge.init();
  registerSubAgentIpcHandlers(() => bridge);
  await handlers.get('subagent.spawn')!({}, { sessionId: 's', prompt: 'test' });
  send.mockClear();
  expect(await handlers.get('subagent.close')!({}, 'a')).toBe(true);
  expect(send).toHaveBeenCalledWith({
    type: 'subagent.status',
    payload: { sessionId: 's', agentId: 'a', status: 'closed', nickname: 'demo' },
  });
  for (const result of ['first', 'second']) {
    send.mockClear();
    expect(await handlers.get('subagent.resume')!({}, 'a')).toBe(true);
    agentEvents.emit('complete', { ...thread, status: 'completed', result });
    expect(send).toHaveBeenCalledWith({
      type: 'subagent.status',
      payload: { sessionId: 's', agentId: 'a', status: 'running', nickname: 'demo' },
    });
    expect(send).toHaveBeenCalledWith({
      type: 'subagent.completed',
      payload: { sessionId: 's', agentId: 'a', result, nickname: 'demo' },
    });
  }
});
