/**
 * Chasse aux bogues du 9/11 — zone agent-racine.
 *
 * La reprise d'une session (--resume / --continue) passe par
 * hydratePersistedSession(). Le prompt système construit à la création de
 * l'agent doit rester en tête (messages[0]) et l'historique restauré venir
 * après, que le prompt soit déjà prêt (reprise interactive) ou pas encore
 * (reprise sans console : index.ts hydrate avant d'attendre systemPromptReady).
 *
 * Aucun réseau : la sonde de contexte du fournisseur est neutralisée et fetch
 * échoue s'il est appelé.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/memory/persistent-memory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/memory/persistent-memory.js')>();
  actual.PersistentMemoryManager.prototype.initialize = () => Promise.resolve();
  return {
    ...actual,
    initializeMemory: () => Promise.resolve(undefined as never),
  };
});

vi.mock('../../src/config/local-runtime-context.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config/local-runtime-context.js')>();
  return { ...actual, primeLocalRuntimeModelConfig: async () => null };
});

import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import type { Session } from '../../src/persistence/session-store.js';

type Peek = { messages: Array<{ role: string; content: unknown }> };

function persisted(): Session {
  const now = new Date().toISOString();
  return {
    id: 'chasse-9nov-reprise',
    name: 'reprise',
    workingDirectory: '',
    model: 'grok-code-fast-1',
    messages: [
      { type: 'user', content: 'Ajoute un test', timestamp: now },
      { type: 'assistant', content: 'Fait.', timestamp: now },
    ],
    createdAt: new Date(),
    lastAccessedAt: new Date(),
  };
}

function roles(agent: CodeBuddyAgent): Array<[string, unknown]> {
  return (agent as unknown as Peek).messages.map(m => [m.role, m.role === 'system' ? 'SYSTEM' : m.content]);
}

describe('hydratePersistedSession garde le prompt système en tête', () => {
  let agent: CodeBuddyAgent | undefined;

  beforeEach(() => {
    vi.stubEnv('CODEBUDDY_DISABLE_MCP', 'true');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('réseau interdit dans ce test'); }));
  });

  afterEach(() => {
    agent?.dispose();
    agent = undefined;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('prompt déjà prêt (reprise interactive) : le system reste en messages[0]', async () => {
    agent = new CodeBuddyAgent('test-api-key', undefined, 'grok-code-fast-1', undefined, false);
    await agent.systemPromptReady;
    expect(agent.getSystemPrompt()).toEqual(expect.any(String));

    agent.hydratePersistedSession(persisted());

    expect(agent.getSystemPrompt()).toEqual(expect.any(String));
    expect(roles(agent)).toEqual([
      ['system', 'SYSTEM'],
      ['user', 'Ajoute un test'],
      ['assistant', 'Fait.'],
    ]);
  }, 60_000);

  it('prompt pas encore prêt (reprise sans console) : le system arrive en tête, pas après l\'historique', async () => {
    agent = new CodeBuddyAgent('test-api-key', undefined, 'grok-code-fast-1', undefined, false);
    // Même ordre qu'index.ts:1281 puis 1307 : hydratation, puis attente du prompt.
    agent.hydratePersistedSession(persisted());
    await agent.systemPromptReady;

    expect(roles(agent)).toEqual([
      ['system', 'SYSTEM'],
      ['user', 'Ajoute un test'],
      ['assistant', 'Fait.'],
    ]);
  }, 60_000);
  it.each([false, true])('native auxiliary system message preserves primary prompt (ready=%s)', async ready => {
    agent = new CodeBuddyAgent('test-api-key', undefined, 'grok-code-fast-1', undefined, false, undefined, undefined, undefined, 'PRIMARY');
    if (ready) await agent.systemPromptReady;
    const internal = agent as unknown as { codebuddyClient: { isAnthropicNative(): boolean } };
    vi.spyOn(internal.codebuddyClient, 'isAnthropicNative').mockReturnValue(true);
    const session = persisted();
    session.messages.at(-1)!.anthropicTranscript = [
      { role: 'system', content: '[Skill: example] auxiliary context' },
      { role: 'user', content: 'Ajoute un test' },
    ];
    agent.hydratePersistedSession(session);
    await agent.systemPromptReady;
    expect((agent as unknown as Peek).messages.map(m => m.content)).toEqual([
      'PRIMARY', '[Skill: example] auxiliary context', 'Ajoute un test',
    ]);
  }, 60_000);

  it.each([false, true])('native primary is installed exactly once (ready=%s)', async ready => {
    agent = new CodeBuddyAgent('test-api-key', undefined, 'grok-code-fast-1', undefined, false, undefined, undefined, undefined, 'PRIMARY');
    if (ready) await agent.systemPromptReady;
    const internal = agent as unknown as { codebuddyClient: { isAnthropicNative(): boolean } };
    vi.spyOn(internal.codebuddyClient, 'isAnthropicNative').mockReturnValue(true);
    const session = persisted();
    session.messages.at(-1)!.anthropicTranscript = [
      { role: 'system', content: 'PRIMARY' },
      { role: 'system', content: '[Skill: example] auxiliary context' },
      { role: 'user', content: 'Ajoute un test' },
    ];
    agent.hydratePersistedSession(session);
    await agent.systemPromptReady;
    expect((agent as unknown as Peek).messages.filter(m => m.content === 'PRIMARY')).toHaveLength(1);
    agent.hydratePersistedSession(session);
    expect((agent as unknown as Peek).messages.map(m => m.content)).toEqual([
      'PRIMARY', '[Skill: example] auxiliary context', 'Ajoute un test',
    ]);
  }, 60_000);

  it('replaces a tagged historical primary while retaining auxiliary context', async () => {
    agent = new CodeBuddyAgent('test-api-key', undefined, 'grok-code-fast-1', undefined, false, undefined, undefined, undefined, 'PRIMARY');
    const internal = agent as unknown as { codebuddyClient: { isAnthropicNative(): boolean } };
    vi.spyOn(internal.codebuddyClient, 'isAnthropicNative').mockReturnValue(true);
    const session = persisted();
    session.messages.at(-1)!.anthropicTranscript = [
      { role: 'system', name: 'codebuddy-system-prompt', content: 'OLD PRIMARY' },
      { role: 'system', content: '[Skill: example] auxiliary context' },
      { role: 'user', content: 'Ajoute un test' },
    ];
    agent.hydratePersistedSession(session);
    await agent.systemPromptReady;
    expect((agent as unknown as Peek).messages.map(m => m.content)).toEqual([
      'PRIMARY', '[Skill: example] auxiliary context', 'Ajoute un test',
    ]);
  }, 60_000);

});
