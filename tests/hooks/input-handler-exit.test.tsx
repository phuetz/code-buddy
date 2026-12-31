import React, { useState, useRef } from 'react';
import { PassThrough } from 'node:stream';
import { render, Text } from 'ink';
import { afterEach, expect, it, vi } from 'vitest';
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


const inference = vi.hoisted(() => vi.fn(async (): Promise<void> => {}));
const enabled = vi.hoisted(() => ({ value: false }));
vi.mock('../../src/memory/user-model.js', () => ({ runUserDialecticInference: inference }));
vi.mock('../../src/config/feature-flags.js', () => ({ isFeatureEnabled: () => enabled.value }));

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); inference.mockClear(); });

it.each([[false, false], [true, false], [false, true], [true, true]])('waits for session inference=%s before exiting, finalize=%s', async (optIn, finalize) => {
  vi.stubEnv('CODEBUDDY_LEARNING_FINALIZE', finalize ? 'true' : undefined);
  enabled.value = optIn;
  let finishInference!: () => void;
  if (optIn) inference.mockImplementationOnce(() => new Promise<void>(resolve => { finishInference = resolve; }));
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24 });
  stdout.resume();
  const agent = { getClient: () => ({}) } as unknown as CodeBuddyAgent;
  let editor: ReturnType<typeof useInputHandler>;
  function App() {
    const [chatHistory, setChatHistory] = useState<ChatEntry[]>([{ type: 'user', content: 'hello', timestamp: new Date() }]);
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
    const exited = vi.fn();
    void app.waitUntilExit().then(exited);
    void editor!.handleInputSubmit(optIn ? 'exit' : 'quit');
    if (optIn) {
      await vi.waitFor(() => expect(inference).toHaveBeenCalledTimes(1));
      expect(exit).not.toHaveBeenCalled();
      finishInference();
    } else expect(inference).not.toHaveBeenCalled();
    if (finalize) {
      expect(exit).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(exited).toHaveBeenCalled(), { timeout: 500 });
    } else await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 500 });
  } finally { app.unmount(); stdin.destroy(); stdout.destroy(); }
});
