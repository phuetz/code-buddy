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

vi.mock('../../src/input/multimodal-input.js', () => ({ getMultimodalInputManager: () => ({ loadFromClipboard: async () => ({ localPath: '/workspace/an image.png' }) }) }));

import { MessageQueue } from '../../src/agent/message-queue.js';

async function harness() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30 }); stdout.resume();
  const queue = new MessageQueue();
  const calls: string[] = [];
  const releases: Array<() => void> = [];
  const abort = vi.fn(() => releases.at(-1)?.());
  const agent = {
    async *processUserMessageStream(text: string) {
      calls.push(text);
      await new Promise<void>(resolve => releases.push(resolve));
      yield { type: 'done' };
    },
    getMessageQueue: () => queue,
    setMessageQueueMode: (mode: Parameters<MessageQueue['setMode']>[0]) => queue.setMode(mode),
    abortCurrentOperation: abort,
    getCurrentModel: () => 'gpt-4o',
    getClient: () => ({}), persistInteractiveSession: async () => {},
  } as unknown as CodeBuddyAgent;
  let editor!: ReturnType<typeof useInputHandler>;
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
    debug: true, patchConsole: false });
  await vi.waitFor(() => expect(editor).toBeDefined());
  return { stdin, calls, queue, abort, releases, editor: () => editor, close() {
    releases.forEach(resolve => resolve()); app.unmount(); stdin.destroy(); stdout.destroy(); queue.clear();
  } };
}

it('routes busy input into the engine steering queue from the live editor', async () => {
  const h = await harness();
  try {
    await h.editor().handleInputSubmit('/busy steer');
    const turn = h.editor().handleInputSubmit('first');
    await vi.waitFor(() => expect(h.calls).toEqual(['first']));
    await h.editor().handleInputSubmit('change direction');
    expect(h.queue.getMode()).toBe('steer');
    expect(h.queue.consumeSteeringMessage()?.content).toBe('change direction');
    expect(h.editor().queuedMessageCount).toBe(0);
    h.releases[0]!(); await turn;
  } finally { h.close(); }
});

it('aborts before processing input in busy interrupt mode', async () => {
  const h = await harness();
  try {
    await h.editor().handleInputSubmit('/busy interrupt');
    const turn = h.editor().handleInputSubmit('first');
    await vi.waitFor(() => expect(h.calls).toEqual(['first']));
    await h.editor().handleInputSubmit('replacement');
    expect(h.abort).toHaveBeenCalledOnce();
    await turn;
    await vi.waitFor(() => expect(h.calls).toEqual(['first', 'replacement']));
    h.releases[1]!();
  } finally { h.close(); }
});

it('rings once on successful completion when opted in, and stays silent by default', async () => {
  const h = await harness();
  const write = vi.spyOn(process.stdout, 'write');
  try {
    for (const enabled of [false, true]) {
      vi.stubEnv('CODEBUDDY_BELL_ON_COMPLETE', String(enabled));
      const before = write.mock.calls.filter(c => c[0] === '\x07').length;
      const turn = h.editor().handleInputSubmit('answer');
      await vi.waitFor(() => expect(h.releases).toHaveLength(enabled ? 2 : 1));
      h.releases.at(-1)!(); await turn;
      expect(write.mock.calls.filter(c => c[0] === '\x07').length - before).toBe(enabled ? 1 : 0);
    }
  } finally { write.mockRestore(); vi.unstubAllEnvs(); h.close(); }
});

it('pastes a clipboard image into the actual input with Ctrl+V without submitting', async () => {
  const h = await harness();
  try {
    h.stdin.write('inspect');
    await vi.waitFor(() => expect(h.editor().input).toBe('inspect'));
    h.stdin.write('\x16');
    await vi.waitFor(() => expect(h.editor().input).toContain('@image:%2Fworkspace%2Fan%20image.png'));
    expect(h.calls).toEqual([]);
  } finally { h.close(); }
});
