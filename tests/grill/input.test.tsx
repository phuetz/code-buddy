import React, { useRef, useState } from 'react';
import { PassThrough } from 'node:stream';
import { render, Text } from 'ink';
import { expect, it, vi } from 'vitest';
import { useInputHandler } from '../../src/hooks/use-input-handler.js';
import type { ChatEntry, CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import { resetEnhancedCommandHandler } from '../../src/commands/enhanced-command-handler.js';

vi.mock('../../src/utils/history-manager.js', () => ({ getHistoryManager: () => ({ add: vi.fn() }) }));
vi.mock('../../src/input/text-to-speech.js', () => ({ getTTSManager: () => ({ getConfig: () => ({ autoSpeak: false }) }) }));
vi.mock('../../src/logging/interaction-logger.js', () => ({ getInteractionLogger: () => ({ getCurrentSessionId: () => null }) }));
vi.mock('../../src/utils/model-config.js', () => ({ loadModelConfig: () => [] }));

it('routes ordinary answers and # / ! inputs through the real Ink hook into the interview, never the agent', async () => {
  const client = { chat: vi.fn().mockResolvedValue({ choices: [{ message: { role: 'assistant', content: JSON.stringify({
    questions: [
      { id: 'Q1', question: 'Locale ?', recommended: 'Locale', dependsOn: [] },
      { id: 'Q2', question: 'JSON ?', recommended: 'JSON', dependsOn: ['Q1'] },
    ], steps: ['Créer src/app.ts puis vérifier les tests unitaires de stockage.'],
  }) }, finish_reason: 'stop' }] }) };
  const agent = { getClient: () => client, getCurrentModel: () => 'fixture',
    processUserMessageStream: vi.fn(), executeBashCommand: vi.fn() };
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 35 });
  stdout.resume();
  let editor: ReturnType<typeof useInputHandler> | undefined;
  let entries: ChatEntry[] = [];
  function App() {
    const [history, setHistory] = useState<ChatEntry[]>([]);
    const [processing, setProcessing] = useState(false);
    const [streaming, setStreaming] = useState(false);
    entries = history;
    editor = useInputHandler({ agent: agent as unknown as CodeBuddyAgent, chatHistory: history, setChatHistory: setHistory,
      isProcessing: processing, setIsProcessing: setProcessing, isStreaming: streaming, setIsStreaming: setStreaming,
      setTokenCount() {}, setProcessingTime() {}, processingStartTime: useRef(0) });
    return <Text>{editor.input}</Text>;
  }
  const app = render(<App />, { stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream, stderr: stdout as unknown as NodeJS.WriteStream,
    debug: true, patchConsole: false });
  const submit = async (input: string) => {
    const count = entries.length;
    stdin.write(input);
    await vi.waitFor(() => expect(editor?.input).toBe(input));
    stdin.write('\r');
    await vi.waitFor(() => expect(entries.length).toBeGreaterThan(count));
    await vi.waitFor(() => expect(editor?.input).toBe(''));
  };
  try {
    await vi.waitFor(() => expect(editor).toBeDefined());
    await submit('/grill Une app locale');
    expect(entries.at(-1)?.content).toContain('Ronde 1');
    await submit('oui');
    expect(entries.at(-1)?.content).toContain('Ronde 2');
    await submit('# write a project instruction');
    expect(entries.at(-1)?.content).toContain('Expected');
    await submit('!touch forbidden.txt');
    expect(entries.at(-1)?.content).toContain('Expected');
    expect(client.chat).toHaveBeenCalledTimes(2);
    expect(agent.processUserMessageStream).not.toHaveBeenCalled();
    expect(agent.executeBashCommand).not.toHaveBeenCalled();
    await submit('/grill cancel');
    expect(entries.at(-1)?.content).toContain('annulé');
  } finally {
    app.unmount(); stdin.destroy(); stdout.destroy(); resetEnhancedCommandHandler();
  }
}, 15000);
