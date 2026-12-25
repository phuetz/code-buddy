// @vitest-environment happy-dom
import React, { StrictMode } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ServerEvent } from '../src/renderer/types';

const nativeListeners = vi.hoisted(() => new Map<string, Set<(...args: unknown[]) => void>>());
vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld(name: string, value: unknown) {
      Object.defineProperty(window, name, { value, configurable: true });
    },
  },
  ipcRenderer: {
    on(channel: string, callback: (...args: unknown[]) => void) {
      const listeners = nativeListeners.get(channel) ?? new Set();
      listeners.add(callback);
      nativeListeners.set(channel, listeners);
    },
    removeListener(channel: string, callback: (...args: unknown[]) => void) {
      nativeListeners.get(channel)?.delete(callback);
    },
    invoke: vi.fn(async (channel: string) => {
      if (channel === 'config.isConfigured') return true;
      return {};
    }),
    send: vi.fn(),
  },
}));

let useIPC: typeof import('../src/renderer/hooks/useIPC').useIPC;
let useAppStore: typeof import('../src/renderer/store').useAppStore;
let MessageCard: typeof import('../src/renderer/components/MessageCard').MessageCard;
beforeAll(async () => {
  // Exercise the actual preload singleton, not a replacement event bus.
  await import('../src/preload/index');
  ({ useIPC } = await import('../src/renderer/hooks/useIPC'));
  ({ useAppStore } = await import('../src/renderer/store'));
  ({ MessageCard } = await import('../src/renderer/components/MessageCard'));
});
afterEach(() => {
  cleanup();
  useAppStore.setState({ sessionStates: {}, sessions: [] });
});

function emit(event: ServerEvent) {
  act(() => {
    for (const listener of nativeListeners.get('server-event') ?? []) listener({}, event);
  });
}

function ChatRoot() {
  useIPC({ listen: true });
  const messages = useAppStore((state) => state.sessionStates.discussion?.messages);
  return <>{messages?.map((message) => <MessageCard key={message.id} message={message} />)}</>;
}

function SettingsPanel() {
  useIPC();
  return null;
}

describe('assistant responses after closing a panel using IPC actions', () => {
  it('still renders a final persisted response after opening and closing Settings', async () => {
    render(<ChatRoot />);
    const settings = render(<SettingsPanel />);
    settings.unmount();
    emit({ type: 'stream.message', payload: { sessionId: 'discussion', message: {
      id: 'reply', sessionId: 'discussion', role: 'assistant', timestamp: 0,
      content: [{ type: 'text', text: 'Bonjour toi. Je suis là, on peut simplement discuter.' }],
    } } });
    await waitFor(() => expect(screen.getByText('Bonjour toi. Je suis là, on peut simplement discuter.')).toBeTruthy());
  });

  it('delivers streamed chunks once with several mounted consumers and cleans up on exit', async () => {
    const app = render(<StrictMode><ChatRoot /><SettingsPanel /><SettingsPanel /></StrictMode>);
    emit({ type: 'stream.partial', payload: { sessionId: 'discussion', delta: 'Bonjour ' } });
    emit({ type: 'stream.partial', payload: { sessionId: 'discussion', delta: 'Patrice.' } });
    await waitFor(() => expect(useAppStore.getState().sessionStates.discussion?.partialMessage).toBe('Bonjour Patrice.'));
    app.unmount();
    expect(nativeListeners.get('server-event')?.size ?? 0).toBe(0);
  });
});
