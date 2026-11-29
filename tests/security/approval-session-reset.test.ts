/**
 * Un changement de session oublie le pont WebSocket et les accords déjà donnés.
 * resetSession() doit aligner wsApprovalBridge sur dispose(), et l'agent
 * doit l'appeler pour clearChat, importConversationState et hydratePersistedSession.
 */
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import type { Session } from '../../src/persistence/session-store.js';

const APPROVAL = {
  operation: 'Run command',
  filename: 'printf QA_SESSION_RESET',
  approvalKey: 'session-reset-probe',
  toolName: 'bash',
  toolArgs: { command: 'printf QA_SESSION_RESET' },
};

afterEach(() => {
  delete process.env.CODEBUDDY_HEADLESS;
  const service = ConfirmationService.getInstance();
  service.setInteractiveBridge(null);
  service.setWsApprovalBridge(null);
  service.resetSession();
});

describe('approval state does not survive a session change', () => {
  it('resetSession drops the WebSocket approval bridge', async () => {
    process.env.CODEBUDDY_HEADLESS = 'true';
    const service = ConfirmationService.getInstance();
    service.setWsApprovalBridge(async () => ({ confirmed: true }));
    const before = await service.requestConfirmation({ ...APPROVAL, forcePrompt: true }, 'bash');
    service.resetSession();
    const after = await service.requestConfirmation({ ...APPROVAL, forcePrompt: true }, 'bash');
    console.log(`ASSERT ws-bridge before=${before.confirmed} after=${after.confirmed} feedback=${JSON.stringify(after.feedback ?? '')}`);
    expect(before.confirmed).toBe(true);
    expect(after.confirmed).toBe(false);
  }, 60_000);

  it('clearChat drops a stray WebSocket bridge', async () => {
    process.env.CODEBUDDY_HEADLESS = 'true';
    const agent = new CodeBuddyAgent('test-api-key');
    try {
      const service = ConfirmationService.getInstance();
      service.setWsApprovalBridge(async () => ({ confirmed: true }));
      agent.clearChat();
      const after = await service.requestConfirmation({ ...APPROVAL, forcePrompt: true }, 'bash');
      console.log(`ASSERT clearChat-ws after=${after.confirmed} feedback=${JSON.stringify(after.feedback ?? '')}`);
      expect(after.confirmed).toBe(false);
    } finally {
      agent.dispose();
    }
  }, 180_000);

  it.each(['clearChat', 'importConversationState', 'hydratePersistedSession'] as const)(
    '%s forgets a scoped dontAskAgain grant',
    async (method) => {
      const workspace = path.join(os.tmpdir(), `session-reset-${method}`);
      const agent = new CodeBuddyAgent('test-api-key');
      try {
        const service = ConfirmationService.getInstance();
        service.setInteractiveBridge(async () => ({ confirmed: true, dontAskAgain: true }));
        const first = await service.requestConfirmation(APPROVAL, 'bash');
        expect(first.confirmed).toBe(true);

        if (method === 'clearChat') {
          agent.clearChat();
        } else if (method === 'importConversationState') {
          agent.importConversationState(agent.exportConversationState());
        } else {
          const now = new Date();
          const session: Session = {
            id: 'session-reset',
            name: 'session-reset',
            workingDirectory: workspace,
            model: 'test-model',
            messages: [],
            createdAt: now,
            lastAccessedAt: now,
          };
          agent.hydratePersistedSession(session);
        }

        let calls = 0;
        service.setInteractiveBridge(async () => {
          calls += 1;
          return { confirmed: false, feedback: 'second refused' };
        });
        const second = await service.requestConfirmation(APPROVAL, 'bash');
        console.log(`ASSERT session-reset method=${method} calls=${calls} second=${second.confirmed} feedback=${JSON.stringify(second.feedback ?? '')}`);
        expect(calls, 'the old scoped grant must not answer').toBe(1);
        expect(second.confirmed).toBe(false);
      } finally {
        agent.dispose();
      }
    },
    180_000,
  );
});
