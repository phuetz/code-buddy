import { beforeEach, expect, it } from 'vitest';
import { useAppStore } from '../src/renderer/store';

const a = { toolUseId: 'A', toolName: 'edit', input: {}, sessionId: 'engine', bridgeId: 'A' };
const b = { ...a, toolUseId: 'B', bridgeId: 'B' };
beforeEach(() => useAppStore.setState({ pendingPermission: null, permissionQueue: [] }));

it('keeps A visible while B arrives, then displays B', () => {
  const store = useAppStore.getState();
  store.setPendingPermission(a);
  store.setPendingPermission(b);
  expect(useAppStore.getState().pendingPermission).toEqual(a);
  store.dismissPermission('A');
  expect(useAppStore.getState().pendingPermission).toEqual(b);
  store.dismissPermission('A'); // stale response must not dismiss B
  expect(useAppStore.getState().pendingPermission).toEqual(b);
  store.dismissPermission('B');
  expect(useAppStore.getState().pendingPermission).toBeNull();
});

it('removes an expired queued B without dismissing A', () => {
  const store = useAppStore.getState();
  store.setPendingPermission(a);
  store.setPendingPermission(b);
  store.dismissPermission('B');
  expect(useAppStore.getState().pendingPermission).toEqual(a);
  store.dismissPermission('A');
  expect(useAppStore.getState().pendingPermission).toBeNull();
});
