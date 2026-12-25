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
const goalLoop = vi.hoisted(() => ({ next: [] as Array<Record<string, unknown> | null> }));
vi.mock('../../src/goals/goal-loop.js', () => ({
  maybeContinueGoalAfterTurn: vi.fn(async () => goalLoop.next.shift() ?? null),
}));
vi.mock('../../src/utils/history-manager.js', () => ({ getHistoryManager: () => ({ add: vi.fn() }) }));
vi.mock('../../src/logging/interaction-logger.js', () => ({ getInteractionLogger: () => ({ getCurrentSessionId: () => null }) }));
vi.mock('../../src/ui/components/CommandSuggestions.js', () => ({ filterCommandSuggestions: () => [] }));
vi.mock('../../src/ui/components/FileAutocomplete.js', () => ({ extractFileReference: () => ({ found: false }), getFileSuggestions: () => [] }));
vi.mock('../../src/utils/model-config.js', () => ({ loadModelConfig: () => [] }));


async function runTwoTurns(outcome: Record<string, unknown>): Promise<string[]> {
  goalLoop.next = [outcome, null];
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24 });
  stdout.resume();
  const events: string[] = [];
  const agent = {
    async *processUserMessageStream(text: string) {
      events.push(`turn:${text}`);
      yield { type: 'done' };
    },
    getClient: () => ({}),
    persistInteractiveSession: async () => { events.push('persist'); },
    clearChat: () => { events.push('clear'); },
  } as unknown as CodeBuddyAgent;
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
    stdout: stdout as unknown as NodeJS.WriteStream, stderr: stdout as unknown as NodeJS.WriteStream, debug: true, patchConsole: false });
  try {
    await vi.waitFor(() => expect(editor!).toBeDefined());
    await editor!.handleInputSubmit('premier');
    await vi.waitFor(() => expect(events.filter((e) => e.startsWith('turn:'))).toHaveLength(2));
    await vi.waitFor(() => expect(events.filter((e) => e === 'persist')).toHaveLength(2));
    return events;
  } finally {
    app.unmount();
    stdin.destroy(); stdout.destroy();
  }
}

it('/loop --memento : vide le contexte de l’agent avant la relance qui porte le carnet', async () => {
  const events = await runTwoTurns({ mementoReset: true, continuationPrompt: 'CARNET + suite' });
  expect(events).toEqual(['turn:premier', 'persist', 'clear', 'turn:CARNET + suite', 'persist']);
});

it('sans Memento, la relance garde le contexte', async () => {
  const events = await runTwoTurns({ continuationPrompt: 'suite' });
  expect(events).toEqual(['turn:premier', 'persist', 'turn:suite', 'persist']);
});
