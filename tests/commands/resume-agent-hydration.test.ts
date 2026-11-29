/**
 * /resume avec un vrai CodeBuddyAgent et un vrai SessionStore (HOME isolé,
 * sessions dans un répertoire temporaire) : la session reprise passe par
 * hydratePersistedSession, donc un appel d'outil sans résultat est réparé
 * avant le prochain envoi au fournisseur. Aucun réseau.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/memory/persistent-memory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/memory/persistent-memory.js')>();
  actual.PersistentMemoryManager.prototype.initialize = () => Promise.resolve();
  return { ...actual, initializeMemory: () => Promise.resolve(undefined as never) };
});

vi.mock('../../src/config/local-runtime-context.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config/local-runtime-context.js')>();
  return { ...actual, primeLocalRuntimeModelConfig: async () => null };
});

type Msg = { role: string; content: unknown; tool_calls?: Array<{ id: string }>; tool_call_id?: string };

describe('/resume avec un agent réel', () => {
  let dir: string;
  let agent: { dispose(): void } | undefined;
  let agentModule: typeof import('../../src/agent/codebuddy-agent.js');
  let resumeModule: typeof import('../../src/commands/handlers/resume-handler.js');

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-real-'));
    vi.stubEnv('CODEBUDDY_SESSIONS_DIR', dir);
    vi.stubEnv('CODEBUDDY_DISABLE_MCP', 'true');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('réseau interdit dans ce test'); }));
    vi.resetModules();
    // Loading the real agent graph is setup, not part of the resume assertion.
    // Wait for both imports rather than spending the test's 20 s on cold startup.
    agentModule = await import('../../src/agent/codebuddy-agent.js');
    resumeModule = await import('../../src/commands/handlers/resume-handler.js');
  }, 60_000);

  afterEach(() => {
    agent?.dispose();
    agent = undefined;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reprend la session choisie et répare l’appel d’outil resté sans résultat', async () => {
    const { CodeBuddyAgent } = agentModule;
    const { resumeIntoChat, listResumableSessions } = resumeModule;
    const real = new CodeBuddyAgent('test-api-key', undefined, 'grok-code-fast-1', undefined, false);
    agent = real;
    const store = real.getSessionStore();
    const now = new Date().toISOString();
    const orphan = { id: 'call_orphelin', type: 'function' as const, function: { name: 'view_file', arguments: '{"path":"a.txt"}' } };
    await store.saveSession({
      id: 'reprise-orpheline-0001',
      name: 'Session 22/11/2026',
      workingDirectory: process.cwd(),
      model: 'grok-code-fast-1',
      messages: [
        { type: 'user', content: 'Lis a.txt', timestamp: now },
        { type: 'assistant', content: '', timestamp: now, toolCalls: [orphan] },
        { type: 'user', content: 'Alors ?', timestamp: now },
      ],
      createdAt: new Date(),
      lastAccessedAt: new Date(),
    });

    const rows = listResumableSessions(store.listSessions(), { cwd: process.cwd(), excludeId: store.getCurrentSessionId() });
    expect(rows.map((r) => r.id)).toContain('reprise-orpheline-0001');
    expect(rows.find((r) => r.id === 'reprise-orpheline-0001')).toMatchObject({ title: 'Lis a.txt', turns: 2 });

    let shown: Array<{ content: string }> = [];
    const outcome = await resumeIntoChat(real, 'reprise-orph', (update) => { shown = update(shown as never) as never; });
    expect(outcome.kind).toBe('resumed');
    expect(store.getCurrentSessionId()).toBe('reprise-orpheline-0001');
    expect(shown.at(-1)?.content).toContain('📂 Session reprise');

    const messages = (real as unknown as { messages: Msg[] }).messages;
    const callIds = messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []);
    const resultIds = new Set(messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
    // Chaque appel encore présent a son résultat : la paire est réparée.
    for (const id of callIds) expect(resultIds.has(id)).toBe(true);
    expect(messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['Lis a.txt', 'Alors ?']);
  });
});
