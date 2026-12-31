import React, { useState, useRef } from 'react';
import { PassThrough } from 'node:stream';
import { render, Text } from 'ink';
import { expect, it, vi } from 'vitest';
import { useInputHandler } from '../../src/hooks/use-input-handler.js';
import type { ChatEntry, CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';

const keyboard = vi.hoisted(() => ({ send: vi.fn() as (text: string, key: { shift: boolean; tab: boolean }) => void }));
vi.mock('../../src/hooks/use-terminal-input.js', () => ({
  useTerminalInput: (handler: typeof keyboard.send) => { keyboard.send = handler; },
}));
const session = vi.hoisted(() => ({ setSessionFlag: vi.fn(), disabled: false }));
vi.mock('../../src/config/managed-settings.js', () => ({ isPermissionBypassDisabled: () => session.disabled }));
vi.mock('../../src/utils/confirmation-service.js', () => ({ ConfirmationService: { getInstance: () => ({ setSessionFlag: session.setSessionFlag, getSessionFlags: () => ({ allOperations: false }) }) } }));
vi.mock('../../src/commands/slash-commands.js', () => ({ getSlashCommandManager: () => ({ getCommands: () => [] }) }));
vi.mock('../../src/commands/client-dispatcher.js', () => ({ ClientCommandDispatcher: { dispatch: vi.fn() } }));
vi.mock('../../src/input/text-to-speech.js', () => ({ getTTSManager: () => ({ getConfig: () => ({ autoSpeak: false }) }) }));
vi.mock('../../src/goals/goal-loop.js', () => ({ maybeContinueGoalAfterTurn: vi.fn(async () => null) }));
vi.mock('../../src/utils/history-manager.js', () => ({ getHistoryManager: () => ({ add: vi.fn() }) }));
vi.mock('../../src/logging/interaction-logger.js', () => ({ getInteractionLogger: () => ({ getCurrentSessionId: () => null }) }));
vi.mock('../../src/ui/components/CommandSuggestions.js', () => ({ filterCommandSuggestions: () => [] }));
vi.mock('../../src/ui/components/FileAutocomplete.js', () => ({ extractFileReference: () => ({ found: false }), getFileSuggestions: () => [] }));
vi.mock('../../src/utils/model-config.js', () => ({ loadModelConfig: () => [] }));


// Banc v2 (F14) : lancé avec --permission-mode acceptEdits, le pied du chat
// disait « Edits: ask first » alors que les éditions étaient automatiques.
it.each([
  ['acceptEdits', true],
  ['bypassPermissions', true],
  ['default', false],
] as const)('starts with automatic edits shown when the permission mode is %s', async (mode, expected) => {
  const { getPermissionModeManager } = await import('../../src/security/permission-modes.js');
  const manager = getPermissionModeManager();
  const previous = manager.getMode();
  manager.setMode(mode);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24 });
  stdout.resume();
  const agent = { getClient: () => ({}) } as unknown as CodeBuddyAgent;
  let editor: ReturnType<typeof useInputHandler>;
  function App() {
    const [chatHistory, setChatHistory] = useState<ChatEntry[]>([]);
    const [isProcessing, setIsProcessing] = useState(false);
    const [isStreaming, setIsStreaming] = useState(false);
    editor = useInputHandler({ agent, chatHistory, setChatHistory, isProcessing, setIsProcessing,
      isStreaming, setIsStreaming, setTokenCount() {}, setProcessingTime() {}, processingStartTime: useRef(0) });
    return <Text>{String(editor.autoEditEnabled)}</Text>;
  }
  const app = render(<App />, { stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream, stderr: stdout as unknown as NodeJS.WriteStream, debug: true, patchConsole: false });
  try {
    await vi.waitFor(() => expect(editor!).toBeDefined());
    expect(editor!.autoEditEnabled).toBe(expected);
    if (mode === 'default') {
      session.disabled = true;
      keyboard.send('', { shift: true, tab: true });
      expect(editor!.autoEditEnabled).toBe(false);
      expect(session.setSessionFlag).not.toHaveBeenCalled();
      session.disabled = false;
      keyboard.send('', { shift: true, tab: true });
      await vi.waitFor(() => expect(editor!.autoEditEnabled).toBe(true));
      expect(session.setSessionFlag).toHaveBeenCalledWith('allOperations', true);
    }
  } finally {
    session.disabled = false;
    manager.setMode(previous);
    app.unmount();
    stdin.destroy(); stdout.destroy();
  }
});
