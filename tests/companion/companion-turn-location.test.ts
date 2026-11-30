import { describe, expect, it, vi } from 'vitest';
import { runCompanionTurn } from '../../src/companion/companion-turn.js';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';

// Fictitious position (Lyon), already rounded as the WS layer formats it.
const LOCATION_BLOCK = '<location_context ephemeral="true">\nlat: 45.758\nlon: 4.832\n</location_context>';

function captureChat() {
  const seen: CodeBuddyMessage[][] = [];
  const chat = vi.fn(async (messages: CodeBuddyMessage[]) => {
    seen.push(messages);
    return {
      choices: [{ message: { content: 'Tu es à Bellecour.', role: 'assistant' } }],
      model: 'fake-model',
    } as never;
  });
  return { chat, seen };
}

const baseOptions = {
  surface: 'mobile' as const,
  env: { CODEBUDDY_LISA_SELFIE: 'false' } as NodeJS.ProcessEnv,
  resolveProvider: () => ({ apiKey: 'k', baseUrl: 'http://127.0.0.1:4199/v1', model: 'm' }),
};

describe('runCompanionTurn turnContext', () => {
  it('puts the location block in the system prompt, not in the user message', async () => {
    const { chat, seen } = captureChat();
    await runCompanionTurn('où suis-je ?', { ...baseOptions, chat, turnContext: LOCATION_BLOCK });

    const messages = seen[0] ?? [];
    const system = messages.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');
    const user = messages.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n');
    expect(system).toContain(LOCATION_BLOCK);
    expect(user).not.toContain('location_context');
    expect(user).toContain('où suis-je ?');
  });

  it('adds nothing when no turn context is given', async () => {
    const { chat, seen } = captureChat();
    await runCompanionTurn('où suis-je ?', { ...baseOptions, chat });
    expect(JSON.stringify(seen[0])).not.toContain('location_context');
  });
});
