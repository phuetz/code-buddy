// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { ServerEvent } from '../src/renderer/types';

const native = vi.hoisted(() => ({ listeners: new Set<(...args: unknown[]) => void>(), send: vi.fn() }));
vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld(name: string, value: unknown) {
      Object.defineProperty(window, name, { value, configurable: true });
    },
  },
  ipcRenderer: {
    on(channel: string, callback: (...args: unknown[]) => void) {
      if (channel === 'server-event') native.listeners.add(callback);
    },
    removeListener(_channel: string, callback: (...args: unknown[]) => void) { native.listeners.delete(callback); },
    invoke: vi.fn(async () => ({})),
    send: native.send,
  },
}));

let useIPC: typeof import('../src/renderer/hooks/useIPC').useIPC;
let useAppStore: typeof import('../src/renderer/store').useAppStore;
beforeAll(async () => {
  await import('../src/preload/index');
  ({ useIPC } = await import('../src/renderer/hooks/useIPC'));
  ({ useAppStore } = await import('../src/renderer/store'));
});
afterEach(() => {
  cleanup();
  useAppStore.setState({ pendingPermission: null, permissionQueue: [] });
});
function emit(event: ServerEvent) {
  act(() => { for (const listener of native.listeners) listener({}, event); });
}
const request = (id: string) => ({ toolUseId: id, toolName: 'edit', input: {}, sessionId: 'engine', bridgeId: id });

it('routes B then A by ID through the real preload and ignores a duplicate response', () => {
  const hook = renderHook(() => useIPC({ listen: true }));
  emit({ type: 'permission.request', payload: request('A') });
  emit({ type: 'permission.request', payload: request('B') });
  expect(useAppStore.getState().pendingPermission?.toolUseId).toBe('A');
  act(() => hook.result.current.respondToPermission('B', 'deny', 'B only'));
  expect(native.send).toHaveBeenCalledWith('permission.bridge.response', { id: 'B', response: 'deny', reason: 'B only' });
  expect(useAppStore.getState().pendingPermission?.toolUseId).toBe('A');
  native.send.mockClear();
  act(() => hook.result.current.respondToPermission('B', 'allow'));
  expect(native.send).not.toHaveBeenCalled();
  act(() => hook.result.current.respondToPermission('A', 'allow'));
  expect(native.send).toHaveBeenCalledWith('permission.bridge.response', { id: 'A', response: 'allow', reason: undefined });
  expect(useAppStore.getState().pendingPermission).toBeNull();
});

it('consumes disconnect dismissals for active and queued requests', () => {
  renderHook(() => useIPC({ listen: true }));
  emit({ type: 'permission.request', payload: request('A') });
  emit({ type: 'permission.request', payload: request('B') });
  emit({ type: 'permission.dismiss', payload: { toolUseId: 'B' } });
  expect(useAppStore.getState().pendingPermission?.toolUseId).toBe('A');
  emit({ type: 'permission.dismiss', payload: { toolUseId: 'A' } });
  expect(useAppStore.getState().pendingPermission).toBeNull();
  expect(useAppStore.getState().permissionQueue).toEqual([]);
});
