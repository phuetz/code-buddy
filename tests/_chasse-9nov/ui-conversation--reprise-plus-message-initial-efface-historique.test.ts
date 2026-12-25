/**
 * Chasse aux bogues 2026-11-09 — zone ui-conversation.
 *
 * `buddy --continue "message"` : index.ts hydrate la session reprise et passe
 * `initialHistory = agent.getChatHistory()` ET `initialMessage` à ChatInterface.
 * L'effet du message initial doit AJOUTER le nouveau message à la suite de
 * l'historique repris, pas le remplacer.
 */
import React from 'react';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatEntry, CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';

const seen = vi.hoisted(() => ({
  viewEntries: [] as ChatEntry[][],
  handlerHistories: [] as ChatEntry[][],
}));

vi.mock('../../src/hooks/use-input-handler.js', () => ({
  useInputHandler: (opts: { chatHistory: ChatEntry[] }) => {
    seen.handlerHistories.push(opts.chatHistory);
    return {
      input: '', cursorPosition: 0, autoEditEnabled: false, queuedMessageCount: 0,
      commandSuggestions: [], fileSuggestions: [], availableModels: [],
      handleInputSubmit: () => {},
    };
  },
}));
vi.mock('../../src/ui/components/ChatHistory.js', () => ({
  ChatHistory: ({ entries }: { entries: ChatEntry[] }) => {
    seen.viewEntries.push(entries);
    return null;
  },
}));
vi.mock('../../src/ui/components/McpStatus.js', () => ({ MCPStatus: () => null }));
vi.mock('../../src/ui/components/ChatInput.js', () => ({ ChatInput: () => null }));
vi.mock('../../src/ui/components/StatusBlock.js', () => ({ StatusBlock: () => null }));
vi.mock('../../src/ui/components/CommandSuggestions.js', () => ({ CommandSuggestions: () => null }));
vi.mock('../../src/ui/components/FileAutocomplete.js', () => ({ FileAutocomplete: () => null }));
vi.mock('../../src/ui/components/ModelSelection.js', () => ({ ModelSelection: () => null }));

import ChatInterface from '../../src/ui/components/ChatInterface.js';

describe('ChatInterface — reprise de session avec message initial', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    seen.viewEntries.length = 0;
    seen.handlerHistories.length = 0;
  });

  it('garde l’historique repris avant le nouveau message (vue et historique UI)', async () => {
    vi.stubEnv('CODEBUDDY_FOOTER_COST_CONTEXT', 'false');
    vi.stubEnv('CODEBUDDY_SESSION_BANNER', 'false');

    let markPersisted: () => void = () => {};
    const persisted = new Promise<void>((resolve) => { markPersisted = resolve; });

    const agent = {
      getMode: () => 'code',
      getCurrentModel: () => 'model',
      getClient: () => ({ getProviderName: () => 'provider' }),
      isYoloModeEnabled: () => false,
      getSessionCost: () => 0,
      getContextStats: () => ({ totalTokens: 0, maxTokens: 1000, usagePercent: 0 }),
      async *processUserMessageStream() {
        yield { type: 'content', content: 'REPONSE-C' };
        yield { type: 'done' };
      },
      persistInteractiveSession: async () => { markPersisted(); },
    } as unknown as CodeBuddyAgent;

    const resumed: ChatEntry[] = [
      { type: 'user', content: 'HISTORIQUE-A', timestamp: new Date(1_000) },
      { type: 'assistant', content: 'HISTORIQUE-A-REPONSE', timestamp: new Date(2_000) },
    ];

    const output = new PassThrough() as PassThrough & { columns: number; isTTY: boolean };
    output.columns = 120;
    output.isTTY = false;
    output.resume();
    const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (mode: boolean) => void };
    input.isTTY = true;
    input.setRawMode = () => {};
    Object.assign(input, { ref: () => input, unref: () => input });

    const app = render(
      React.createElement(ChatInterface, { agent, initialHistory: resumed, initialMessage: 'NOUVEAU-B' }),
      { stdout: output, stdin: input, exitOnCtrlC: false, patchConsole: false },
    );
    try {
      await persisted;
      // Attendre (sans délai fixe) que la vue ait reçu la réponse du tour initial.
      await vi.waitFor(() => {
        const last = seen.viewEntries.at(-1) ?? [];
        expect(last.map((e) => e.content)).toContain('REPONSE-C');
      });

      // Le premier rendu montre bien l'historique repris (initialHistory arrive dans la vue).
      expect((seen.viewEntries[0] ?? []).map((e) => e.content)).toEqual([
        'HISTORIQUE-A',
        'HISTORIQUE-A-REPONSE',
      ]);

      const viewContents = (seen.viewEntries.at(-1) ?? []).map((e) => e.content);
      expect(viewContents, 'contenu final passé à <ChatHistory entries>').toEqual([
        'HISTORIQUE-A',
        'HISTORIQUE-A-REPONSE',
        'NOUVEAU-B',
        'REPONSE-C',
      ]);

      const handlerContents = (seen.handlerHistories.at(-1) ?? []).map((e) => e.content);
      expect(handlerContents, 'chatHistory transmis à useInputHandler').toContain('HISTORIQUE-A');
    } finally {
      app.unmount();
    }
  });
});
