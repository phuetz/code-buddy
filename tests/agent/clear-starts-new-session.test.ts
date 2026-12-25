/**
 * `/clear` says "Starting fresh conversation" but only emptied the chat
 * history: the session id stayed current, so the next interactive turn
 * rewrote the SAME session file with the new conversation and the previous
 * one was gone for good. After a clear, the next turn starts a new session.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import type { ChatEntry } from '../../src/agent/types.js';
import { SessionStore } from '../../src/persistence/session-store.js';

const entry = (type: ChatEntry['type'], content: string): ChatEntry => ({ type, content, timestamp: new Date() });

describe('/clear keeps the saved conversation', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clear-session-'));
    vi.stubEnv('CODEBUDDY_SESSIONS_DIR', dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('starts a new session after clearChat instead of overwriting the previous one', async () => {
    const store = new SessionStore({ useSQLite: false });
    let history: ChatEntry[] = [entry('user', 'Q1 important'), entry('assistant', 'R1')];
    const shape = {
      sessionStore: store,
      codebuddyClient: { resetAdvisorConversation: vi.fn() },
      historyManager: {
        getChatHistory: () => history,
        clearAll: () => { history = []; },
      },
      interactivePersistence: Promise.resolve(),
      getCurrentModel: () => 'fixture-model',
      saveCurrentSession: () => store.updateCurrentSession(history),
      emit: () => true,
    };
    const persist = () => CodeBuddyAgent.prototype.persistInteractiveSession.call(shape as never);

    await persist();
    const firstId = store.getCurrentSessionId();
    expect(firstId).toBeTruthy();

    CodeBuddyAgent.prototype.clearChat.call(shape as never);
    expect(shape.codebuddyClient.resetAdvisorConversation).toHaveBeenCalledOnce();
    history.push(entry('user', 'nouvelle question'), entry('assistant', 'nouvelle réponse'));
    await persist();

    expect(store.getCurrentSessionId()).not.toBe(firstId);
    const reader = new SessionStore({ useSQLite: false });
    expect((await reader.loadSession(firstId!))?.messages.map((m) => m.content)).toEqual(['Q1 important', 'R1']);
    expect((await reader.loadSession(store.getCurrentSessionId()!))?.messages.map((m) => m.content))
      .toEqual(['nouvelle question', 'nouvelle réponse']);
  });
});
