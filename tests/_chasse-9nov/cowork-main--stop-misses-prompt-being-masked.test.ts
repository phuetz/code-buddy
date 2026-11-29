/**
 * Chasse aux bugs du 2026-11-09 — zone cowork-main (contre-relecture).
 *
 * Défaut affirmé : un message envoyé juste avant « Stop », dont le masquage des
 * secrets du projet n'est pas fini, s'exécute APRÈS l'arrêt. `stopSession`
 * vide `promptQueues` (session-manager.ts:2288) mais ignore `promptPreparations` ;
 * `enqueuePrompt` (l.2080) appelle `queuePrompt` une fois le masquage terminé,
 * qui relance `processQueue` faute de contrôleur actif.
 *
 * Ce test affirme le comportement CORRECT (le message soumis avant Stop est
 * abandonné, comme un message déjà en file) : il doit échouer sur le code actuel.
 * Ordre inverse (Stop PUIS envoi) : voulu, couvert par
 * cowork/tests/session-manager-queue-concurrency.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import type { DatabaseInstance } from '../../cowork/src/main/db/database.js';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => process.env.TMPDIR || '/tmp',
    getVersion: () => '0.0.0',
  },
}));

// Le journal est construit dès l’initialisation du gestionnaire. Ce test observe
// la file et ses statuts, sans ouvrir le répertoire utilisateur d’Electron.
vi.mock('../../cowork/src/main/session/turn-journal', () => ({
  TurnJournal: class {
    append = vi.fn();
  },
}));

vi.mock('electron-store', () => {
  class MockStore {
    public store: Record<string, unknown>;
    public path = 'mock-stop-masking-config-store.json';
    constructor(options: { defaults?: Record<string, unknown> }) {
      this.store = { ...(options?.defaults || {}) };
    }
    get(key: string): unknown {
      return this.store[key];
    }
    set(key: string | Record<string, unknown>, value?: unknown): void {
      if (typeof key === 'string') {
        this.store[key] = value;
        return;
      }
      this.store = { ...this.store, ...key };
    }
  }
  return { default: MockStore };
});

vi.mock('../../cowork/src/main/claude/agent-runner', () => ({
  ClaudeAgentRunner: class {
    run = vi.fn();
    cancel = vi.fn();
    handleQuestionResponse = vi.fn();
  },
}));

vi.mock('../../cowork/src/main/mcp/mcp-config-store', () => ({
  mcpConfigStore: { getEnabledServers: () => [] },
}));

// Génération de titre (SDK propre à cowork/) : sans rapport avec la file.
vi.mock('../../cowork/src/main/claude/claude-sdk-one-shot', () => ({
  generateTitleWithClaudeSdk: vi.fn(async () => null),
}));

import { SessionManager } from '../../cowork/src/main/session/session-manager.js';

function createMockDb(): DatabaseInstance {
  return {
    sessions: {
      create: vi.fn(),
      get: vi.fn(() => null),
      getAll: vi.fn(() => []),
      update: vi.fn(),
      delete: vi.fn(),
    },
    messages: {
      create: vi.fn(),
      getBySessionId: vi.fn(() => []),
      delete: vi.fn(),
      deleteBySessionId: vi.fn(),
    },
    traceSteps: {
      create: vi.fn(),
      update: vi.fn(),
      getBySessionId: vi.fn(() => []),
      deleteBySessionId: vi.fn(),
    },
  } as unknown as DatabaseInstance;
}

describe('cowork-main — Stop pendant le masquage des secrets', () => {
  it("n'exécute pas, après Stop, un message soumis avant Stop et encore en masquage", async () => {
    let releaseMask!: () => void;
    const maskGate = new Promise<void>((resolve) => {
      releaseMask = resolve;
    });
    const redactor = {
      redact: vi.fn(async (_root: unknown, text: unknown) => {
        await maskGate; // analyse asynchrone des secrets du projet en cours
        return { ok: true as const, data: String(text) };
      }),
    };

    const statuses: string[] = [];
    const sendToRenderer = vi.fn((event: { type: string; payload?: { status?: string } }) => {
      if (event.type === 'session.status' && event.payload?.status) statuses.push(event.payload.status);
    });

    const manager = new SessionManager(
      createMockDb(),
      sendToRenderer as never,
      undefined,
      undefined,
      undefined,
      undefined,
      redactor,
    );
    const promptsRun: string[] = [];
    const internals = manager as unknown as {
      processPrompt: (session: unknown, prompt: string) => Promise<void>;
      loadSession: (id: string) => unknown;
    };
    internals.processPrompt = vi.fn(async (_session: unknown, prompt: string) => {
      promptsRun.push(prompt);
    });
    internals.loadSession = (id: string) => ({
      id,
      title: 'Lisa',
      createdAt: 0,
      updatedAt: 0,
      status: 'idle' as const,
      cwd: '/tmp',
      mountedPaths: [],
      allowedTools: [],
      memoryEnabled: false,
    });

    // L'utilisateur envoie un message…
    const submitted = manager.continueSession('s1', 'message');
    await vi.waitFor(() => expect(redactor.redact).toHaveBeenCalled());
    // Témoin : le masquage retient bien le message, rien n'a encore tourné.
    expect(promptsRun).toEqual([]);

    // …puis clique « Stop » avant la fin du masquage.
    manager.stopSession('s1');
    const statusesAtStop = statuses.length;

    // Le masquage se termine après l'arrêt. queuePrompt -> processQueue appelle
    // processPrompt de façon synchrone : à la résolution de `submitted`, un tour
    // relancé a déjà démarré. setImmediate laisse en plus filer les microtâches.
    releaseMask();
    await submitted.catch(() => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(promptsRun, 'message soumis avant Stop exécuté après l’arrêt').toEqual([]);
    expect(statuses.slice(statusesAtStop), 'statut repassé à running après Stop').not.toContain('running');
  });
});
