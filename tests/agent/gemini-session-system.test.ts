import { expect, it, vi } from 'vitest';
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import { MessageHistoryManager } from '../../src/agent/facades/message-history-manager.js';
import type { Session } from '../../src/persistence/session-store.js';
import fixture from '../fixtures/gemini-provider-config.json' with { type: 'json' };

// Exercise the actual initialization/hydration methods without starting background services.
it.each(['before', 'after'])('keeps the main system first when hydration runs %s initialization', async order => {
  const historyManager = new MessageHistoryManager();
  const agent = Object.create(CodeBuddyAgent.prototype) as CodeBuddyAgent;
  Object.assign(agent, {
    historyManager,
    customSystemPromptOverride: 'Main instruction',
    primeLocalRuntimeContext: vi.fn().mockResolvedValue(undefined),
    applyRuntimeSystemPromptAppend: (prompt: string) => prompt,
    sessionStore: { convertMessagesToChatEntries: () => [
      { type: 'user', content: 'old question', timestamp: new Date() },
      { type: 'assistant', content: 'old answer', timestamp: new Date() },
    ] },
  });
  const initialize = () => (agent as unknown as {
    initializeAgentSystemPrompt(id: undefined, model: string, instructions: null): Promise<void>;
  }).initializeAgentSystemPrompt(undefined, fixture.provider.model, null);
  const hydrate = () => agent.hydratePersistedSession({ messages: [] } as unknown as Session);
  if (order === 'before') { hydrate(); await initialize(); }
  else { await initialize(); hydrate(); }
  expect(historyManager.getMessages()[0]).toMatchObject({ role: 'system', content: 'Main instruction' });
  expect(historyManager.getMessages().map(message => message.role)).toEqual(['system', 'user', 'assistant']);
});
it('restores a sealed Gemini transcript and does not rebuild its prefix', async () => {
  const historyManager = new MessageHistoryManager();
  const transcript = [
    { role: 'system', content: 'Sealed main', anthropic_stable: true },
    { role: 'user', content: '<workspace_context>stable workspace</workspace_context>' },
  ];
  const agent = Object.create(CodeBuddyAgent.prototype) as CodeBuddyAgent;
  Object.assign(agent, {
    historyManager,
    codebuddyClient: { isGemini: () => true, isAnthropicNative: () => false },
    getCurrentModel: () => fixture.provider.model,
    customSystemPromptOverride: 'Rebuilt main',
    primeLocalRuntimeContext: vi.fn().mockResolvedValue(undefined),
    applyRuntimeSystemPromptAppend: (prompt: string) => prompt,
    sessionStore: { convertMessagesToChatEntries: () => [] },
  });
  agent.hydratePersistedSession({ model: fixture.provider.model, messages: [{ anthropicTranscript: transcript }] } as unknown as Session);
  await (agent as unknown as { initializeAgentSystemPrompt(id: undefined, model: string, instructions: null): Promise<void> })
    .initializeAgentSystemPrompt(undefined, fixture.provider.model, null);
  expect(historyManager.getMessages()).toEqual(transcript);
});
