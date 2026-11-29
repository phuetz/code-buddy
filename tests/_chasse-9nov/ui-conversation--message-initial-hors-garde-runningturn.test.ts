/**
 * Chasse aux bugs du 2026-11-09 — zone ui-conversation.
 *
 * Défaut affirmé : le tour du message initial (`buddy "…"`) est lancé par
 * ChatInterface.processInitialMessage, hors de la garde `runningTurn` de
 * useInputHandler. Une saisie validée pendant ce tour ne part donc pas dans la
 * file (« Enter queue ») : elle démarre un second processUserMessageStream sur
 * le même agent pendant que le premier tourne encore.
 *
 * Ce test affirme le comportement CORRECT : la saisie est mise en file et
 * n'est envoyée qu'après la fin du tour initial.
 */
import React from 'react';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { expect, it, vi } from 'vitest';
import type { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';

const ui = vi.hoisted(() => ({ input: '' }));

vi.mock('../../src/utils/confirmation-service.js', () => ({
  ConfirmationService: {
    getInstance: () => ({
      getSessionFlags: () => ({ allOperations: false }),
      on: () => undefined,
      off: () => undefined,
      // Fusion contestés-suite : le nettoyage de ChatInterface (HEAD) réinitialise la session.
      resetSession: () => undefined,
    }),
  },
}));
vi.mock('../../src/commands/slash-commands.js', () => ({ getSlashCommandManager: () => ({ getCommands: () => [], getCommand: () => undefined }) }));
vi.mock('../../src/commands/client-dispatcher.js', () => ({ ClientCommandDispatcher: { dispatch: vi.fn() } }));
vi.mock('../../src/input/text-to-speech.js', () => ({ getTTSManager: () => ({ getConfig: () => ({ autoSpeak: false }) }) }));
vi.mock('../../src/goals/goal-loop.js', () => ({ maybeContinueGoalAfterTurn: vi.fn(async () => null) }));
vi.mock('../../src/utils/history-manager.js', () => ({ getHistoryManager: () => ({ add: vi.fn() }) }));
vi.mock('../../src/logging/interaction-logger.js', () => ({ getInteractionLogger: () => ({ getCurrentSessionId: () => null }) }));
vi.mock('../../src/utils/model-config.js', () => ({ loadModelConfig: () => [] }));
vi.mock('../../src/ui/components/CommandSuggestions.js', () => ({
  CommandSuggestions: () => null,
  filterCommandSuggestions: () => [],
}));
vi.mock('../../src/ui/components/FileAutocomplete.js', () => ({
  FileAutocomplete: () => null,
  extractFileReference: () => ({ found: false }),
  getFileSuggestions: () => [],
}));
vi.mock('../../src/ui/components/ChatHistory.js', () => ({ ChatHistory: () => null }));
vi.mock('../../src/ui/components/McpStatus.js', () => ({ MCPStatus: () => null }));
vi.mock('../../src/ui/components/StatusBlock.js', () => ({ StatusBlock: () => null }));
vi.mock('../../src/ui/components/ModelSelection.js', () => ({ ModelSelection: () => null }));
vi.mock('../../src/ui/components/StatusBar.js', () => ({ MiniStatusBar: () => null }));
// Le brouillon réel de useInputHandler, observé à travers la saisie affichée.
vi.mock('../../src/ui/components/ChatInput.js', () => ({
  ChatInput: ({ input }: { input: string }) => {
    ui.input = input;
    return null;
  },
}));

import ChatInterface from '../../src/ui/components/ChatInterface.js';

it('met en file une saisie validée pendant le tour du message initial au lieu de lancer un second tour', async () => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30 });
  stdout.resume();

  const calls: string[] = [];
  const release: Array<() => void> = [];
  let active = 0;
  let maxActive = 0;
  const agent = {
    async *processUserMessageStream(text: string) {
      calls.push(text);
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise<void>((resolve) => release.push(resolve));
        yield { type: 'content', content: `réponse à ${text}` };
        yield { type: 'done' };
      } finally {
        active -= 1;
      }
    },
    persistInteractiveSession: async () => {},
    getMessageQueue: () => ({ drain: () => [], enqueue: vi.fn() }),
    abortCurrentOperation: vi.fn(),
    getClient: () => ({ getProviderName: () => 'provider' }),
    getMode: () => 'code',
    getCurrentModel: () => 'model',
    isYoloModeEnabled: () => false,
    getSessionCost: () => 0,
    getContextStats: () => ({ totalTokens: 0, maxTokens: 1000, usagePercent: 0 }),
  } as unknown as CodeBuddyAgent;

  const app = render(React.createElement(ChatInterface, { agent, initialMessage: 'refactorise le module X' }), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  try {
    // Le tour initial est en cours et ne se termine pas tant qu'on ne le libère pas.
    await vi.waitFor(() => expect(calls).toEqual(['refactorise le module X']));

    stdin.write('x');
    await vi.waitFor(() => expect(ui.input).toBe('x'));
    stdin.write('\r');
    // handleSubmit appelle onSubmit puis vide le brouillon : une fois vide,
    // la partie synchrone de handleInputSubmit a déjà décidé (file ou envoi).
    await vi.waitFor(() => expect(ui.input).toBe(''));

    expect(calls, 'aucun second tour ne doit partir pendant le tour du message initial').toEqual([
      'refactorise le module X',
    ]);

    // Fin du tour initial : la saisie en file part alors, et seulement alors.
    release[0]!();
    await vi.waitFor(() => expect(calls).toEqual(['refactorise le module X', 'x']));
    release[1]!();
    await vi.waitFor(() => expect(active).toBe(0));
    expect(maxActive).toBe(1);
  } finally {
    release.forEach((resolve) => resolve());
    app.unmount();
    stdin.destroy();
    stdout.destroy();
  }
});
