import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientCommandDispatcher, type ClientCommandContext } from '../../src/commands/client-dispatcher.js';
import { onSessionPickerRequest } from '../../src/commands/session-picker-request.js';
import { getSlashCommandManager } from '../../src/commands/slash-commands.js';
import { handleHelp } from '../../src/commands/handlers/core-handlers.js';
import type { ChatEntry } from '../../src/agent/types.js';
import type { Session } from '../../src/persistence/session-store.js';

function session(id: string): Session {
  const at = new Date(2026, 10, 22, 8, 0);
  return {
    id,
    name: `Session ${id}`,
    workingDirectory: process.cwd(),
    model: 'qwen3:4b',
    messages: [{ type: 'user', content: `Bonjour ${id}`, timestamp: at.toISOString() }],
    createdAt: at,
    lastAccessedAt: at,
  };
}

function createContext(sessions: Session[]) {
  let entries: ChatEntry[] = [];
  const store = {
    listSessions: vi.fn(() => sessions),
    getCurrentSessionId: vi.fn(() => null),
    resumeSession: vi.fn(async (id: string) => sessions.find((s) => s.id === id) ?? null),
  };
  const agent = {
    getSessionStore: () => store,
    hydratePersistedSession: vi.fn(),
    getChatHistory: vi.fn(() => [{ type: 'user', content: 'historique repris', timestamp: new Date() }]),
    persistInteractiveSession: vi.fn(async () => {}),
  };
  const context = {
    agent,
    chatHistory: [],
    setChatHistory: vi.fn((update: ChatEntry[] | ((prev: ChatEntry[]) => ChatEntry[])) => {
      entries = typeof update === 'function' ? update(entries) : update;
    }),
    setIsProcessing: vi.fn(),
    setIsStreaming: vi.fn(),
    setTokenCount: vi.fn(),
    setProcessingTime: vi.fn(),
    processingStartTime: { current: 0 },
    setInput: vi.fn(),
    clearInput: vi.fn(),
    resetHistory: vi.fn(),
    setShowModelSelection: vi.fn(),
    setSelectedModelIndex: vi.fn(),
    availableModels: [],
    processUserMessage: vi.fn(),
  } as unknown as ClientCommandContext;
  return { context, agent, store, entries: () => entries };
}

let unsubscribe: (() => void) | undefined;
afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
});

describe('/resume dans le dispatcher de l’interface', () => {
  it('sans argument, ouvre le sélecteur avec les sessions du projet', async () => {
    const { context, agent } = createContext([session('aaaa1111'), session('bbbb2222')]);
    const listener = vi.fn();
    unsubscribe = onSessionPickerRequest(listener);
    expect(await ClientCommandDispatcher.dispatch('/resume', context)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0].map((r: { id: string }) => r.id)).toEqual(['aaaa1111', 'bbbb2222']);
    expect(agent.hydratePersistedSession).not.toHaveBeenCalled();
    expect(context.clearInput).toHaveBeenCalled();
  });

  it('sans sélecteur monté, affiche la liste textuelle', async () => {
    const { context, entries } = createContext([session('aaaa1111')]);
    await ClientCommandDispatcher.dispatch('/resume', context);
    expect(entries().at(-1)?.content).toContain('Sessions récentes de ce projet (1)');
  });

  it('sans session, le dit au lieu d’ouvrir un sélecteur vide', async () => {
    const { context, entries } = createContext([]);
    const listener = vi.fn();
    unsubscribe = onSessionPickerRequest(listener);
    await ClientCommandDispatcher.dispatch('/resume', context);
    expect(listener).not.toHaveBeenCalled();
    expect(entries().at(-1)?.content).toBe('Aucune session à reprendre pour ce projet.');
  });

  it('avec un id, reprend directement et remplace la vue', async () => {
    const { context, agent, entries } = createContext([session('aaaa1111'), session('bbbb2222')]);
    await ClientCommandDispatcher.dispatch('/resume bbbb', context);
    expect(agent.hydratePersistedSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'bbbb2222' }));
    expect(entries().map((e) => e.content)).toEqual(['historique repris', expect.stringContaining('📂 Session reprise : Session bbbb2222 (bbbb2222)')]);
  });

  it('remet le compteur de jetons à zéro après une reprise, pas après un échec', async () => {
    const { context } = createContext([session('aaaa1111'), session('bbbb2222')]);
    await ClientCommandDispatcher.dispatch('/resume bbbb', context);
    expect(context.setTokenCount).toHaveBeenCalledWith(0);
    const failed = createContext([session('aaaa1111')]);
    await ClientCommandDispatcher.dispatch('/resume zzzz', failed.context);
    expect(failed.context.setTokenCount).not.toHaveBeenCalled();
  });
});

describe('/resume et /doctor dans le menu / et dans /help', () => {
  it('sont des commandes intégrées, proposées par le menu', () => {
    const manager = getSlashCommandManager();
    expect(manager.getCommand('resume')).toMatchObject({ prompt: '__RESUME_SESSION__', isBuiltin: true });
    expect(manager.getCommand('doctor')).toMatchObject({ prompt: '__DOCTOR__', isBuiltin: true });
    const names = manager.getAllCommands().map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['resume', 'doctor']));
  });

  it('apparaissent dans /help et /help all', async () => {
    const short = (await handleHelp()).entry?.content ?? '';
    expect(short).toMatch(/\/resume\b/);
    expect(short).toMatch(/\/doctor\b/);
    const all = (await handleHelp(['all'])).entry?.content ?? '';
    expect(all).toMatch(/\/resume\b/);
    expect(all).toMatch(/\/doctor\b/);
  });
});
