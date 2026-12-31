import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '../../src/persistence/session-store.js';
import { SessionFacade } from '../../src/agent/facades/session-facade.js';
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';
import type { CheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';

let directory: string | undefined;
afterEach(() => { vi.unstubAllEnvs(); if (directory) rmSync(directory, { recursive: true, force: true }); });

describe('Native transcript persistence', () => {
  it.each([false, true])('round-trips the exact canonical transcript with encryption=%s', async encrypted => {
    directory = mkdtempSync(join(tmpdir(), 'anthropic-session-'));
    vi.stubEnv('CODEBUDDY_SESSIONS_DIR', directory);
    vi.stubEnv('SESSION_ENCRYPTION', String(encrypted));
    const store = new SessionStore({ useSQLite: false, encryptionKeyPath: join(directory, 'key') });
    const session = await store.createSession('native', 'claude-sonnet-5-5');
    const transcript: CodeBuddyMessage[] = [
      { role: 'system', content: 'STABLE', anthropic_stable: true, anthropic_tools: [], anthropic_tools_model: 'claude-sonnet-5-5' },
      { role: 'user', content: 'Question' },
      { role: 'system', content: '<lessons_context>old snapshot</lessons_context>' },
      { role: 'assistant', content: 'Réponse', anthropic_content: [
        { type: 'thinking', thinking: 'opaque', signature: 'SIGNED_PRIVATE_TRANSCRIPT' },
        { type: 'text', text: 'Réponse' },
      ] },
    ];
    const facade = new SessionFacade({ sessionStore: store, checkpointManager: {} as CheckpointManager });
    await facade.saveCurrentSession([
      { type: 'user', content: 'Question', timestamp: new Date() },
      { type: 'assistant', content: 'Réponse', timestamp: new Date() },
    ], undefined, transcript);
    const loaded = await store.loadSession(session.id);
    expect(loaded?.messages.at(-1)?.anthropicTranscript).toEqual(transcript);
    const bytes = readFileSync(join(directory, `${session.id}.json`), 'utf8');
    expect(bytes.includes('SIGNED_PRIVATE_TRANSCRIPT')).toBe(!encrypted);
    const restored = vi.fn();
    CodeBuddyAgent.prototype.hydratePersistedSession.call({
      sessionStore: store,
      codebuddyClient: { isAnthropicNative: () => true },
      getCurrentModel: () => 'claude-sonnet-5-5',
      historyManager: { setChatHistory: vi.fn(), setMessages: restored },
      setWorkingDirectory: vi.fn(),
    } as unknown as CodeBuddyAgent, loaded!);
    expect(restored).toHaveBeenCalledWith(transcript);
  });
});
