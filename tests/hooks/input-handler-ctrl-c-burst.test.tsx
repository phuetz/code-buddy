import React, { useState, useRef } from 'react';
import { PassThrough } from 'node:stream';
import { render, Text } from 'ink';
import { expect, it, vi } from 'vitest';
import { useInputHandler } from '../../src/hooks/use-input-handler.js';
import type { ChatEntry, CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';

vi.mock('../../src/utils/confirmation-service.js', () => ({ ConfirmationService: { getInstance: () => ({ getSessionFlags: () => ({ allOperations: false }) }) } }));
vi.mock('../../src/commands/slash-commands.js', () => ({ getSlashCommandManager: () => ({ getCommands: () => [] }) }));
vi.mock('../../src/commands/client-dispatcher.js', () => ({ ClientCommandDispatcher: { dispatch: vi.fn() } }));
vi.mock('../../src/input/text-to-speech.js', () => ({ getTTSManager: () => ({ getConfig: () => ({ autoSpeak: false }) }) }));
vi.mock('../../src/goals/goal-loop.js', () => ({ maybeContinueGoalAfterTurn: vi.fn(async () => null) }));
vi.mock('../../src/utils/history-manager.js', () => ({ getHistoryManager: () => ({ add: vi.fn() }) }));
vi.mock('../../src/logging/interaction-logger.js', () => ({ getInteractionLogger: () => ({ getCurrentSessionId: () => null }) }));
vi.mock('../../src/ui/components/CommandSuggestions.js', () => ({ filterCommandSuggestions: () => [] }));
vi.mock('../../src/ui/components/FileAutocomplete.js', () => ({ extractFileReference: () => ({ found: false }), getFileSuggestions: () => [] }));
vi.mock('../../src/utils/model-config.js', () => ({ loadModelConfig: () => [] }));


// Banc v2 rejoué (19/10) : après une commande slash, la boucle d'événements
// est occupée quelques secondes ; deux Ctrl+C tapés à une seconde d'écart
// arrivent alors en un seul morceau « \x03\x03 ». Ink ne sort que sur un
// morceau exactement égal à « \x03 » : le chat restait ouvert.
it.each([['\x03\x03'], ['\x03\x03\x03']])('exits on Ctrl+C presses that arrive in one chunk (%j)', async (chunk) => {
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
    return <Text>{editor.input}</Text>;
  }
  const app = render(<App />, { stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream, stderr: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: true });
  let exited = false;
  void app.waitUntilExit().then(() => { exited = true; });
  try {
    await vi.waitFor(() => expect(editor!).toBeDefined());
    stdin.write(chunk);
    await vi.waitFor(() => expect(exited).toBe(true), { timeout: 2000 });
  } finally {
    app.unmount();
    stdin.destroy(); stdout.destroy();
  }
});

it('a single Ctrl+C chunk still goes through Ink and typed text is untouched', async () => {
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
    return <Text>{editor.input}</Text>;
  }
  const app = render(<App />, { stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream, stderr: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: true });
  let exited = false;
  void app.waitUntilExit().then(() => { exited = true; });
  try {
    await vi.waitFor(() => expect(editor!).toBeDefined());
    stdin.write('abc');
    await vi.waitFor(() => expect(editor!.input).toBe('abc'));
    expect(exited).toBe(false);
    stdin.write('\x03');
    await vi.waitFor(() => expect(exited).toBe(true), { timeout: 2000 });
  } finally {
    app.unmount();
    stdin.destroy(); stdout.destroy();
  }
});
