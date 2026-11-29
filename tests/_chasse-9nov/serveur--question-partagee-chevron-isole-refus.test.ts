/**
 * Chasse aux défauts du 2026-11-09 — zone serveur.
 *
 * Défaut affirmé : avec CODEBUDDY_ALEXA_QUESTIONS=true, `questionText()`
 * (src/server/questions/runtime.ts) ne retire que les balises complètes
 * `<...>` ; un chevron isolé (`> out.log`, `2>&1`, `version >= 2`) reste dans
 * le texte, `validateQuestion()` (question-hub.ts) le rejette ('Invalid
 * question'), et le pont de confirmation transforme l'exception en refus
 * définitif `{ confirmed: false, feedback: 'Question store unavailable' }`
 * sans jamais diffuser `confirmation_required`.
 *
 * Ce test affirme le comportement CORRECT : la question est publiée,
 * l'utilisateur la voit et décide.
 */
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuestionHub } from '../../src/server/questions/question-hub.js';
import { closeSharedQuestionHub, questionText } from '../../src/server/questions/runtime.js';
import {
  unwireMobileConfirmationBridge,
  wireMobileConfirmationBridge,
} from '../../src/server/websocket/confirmation-bridge.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import type { WebSocketExtensionContext, WebSocketExtensionRegistration } from '../../src/server/websocket/handler.js';
import type { WebSocketResponse } from '../../src/server/types.js';
import { removeTestDirAsync } from '../helpers/tmp.js';

const roots: string[] = [];
const hubs: QuestionHub[] = [];

afterEach(async () => {
  unwireMobileConfirmationBridge();
  await closeSharedQuestionHub();
  await Promise.all(hubs.splice(0).map(hub => hub.close()));
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await removeTestDirAsync(root);
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chasse-chevron-'));
  roots.push(root);
  return root;
}

const choix = [{ id: 'yes', texte: 'Confirmer' }, { id: 'no', texte: 'Refuser' }];

describe('question partagée — chevron isolé dans le texte', () => {
  it('questionText produit un texte que QuestionHub.publish accepte (redirection shell)', async () => {
    const root = await makeRoot();
    const hub = new QuestionHub(path.join(root, 'q.json'));
    hubs.push(hub);
    const texte = questionText('Run command outside the workspace sandbox: npm test > out.log 2>&1');

    const outcome = await hub.publish({ texte, choix, classe: 'confirmation', expiresAt: Date.now() + 30_000 })
      .then(q => ({ published: true, texte: q.texte }), (error: Error) => ({ published: false, error: error.message }));

    expect(outcome).toEqual({ published: true, texte: expect.stringContaining('out.log') });
  });

  it('le pont de confirmation diffuse la question au téléphone au lieu de refuser', async () => {
    const root = await makeRoot();
    vi.stubEnv('CODEBUDDY_ALEXA_QUESTIONS', 'true');
    vi.stubEnv('CODEBUDDY_ALEXA_QUESTIONS_PATH', path.join(root, 'questions.json'));

    const frames: WebSocketResponse[] = [];
    let onFirstFrame: (frame: WebSocketResponse) => void = () => {};
    const firstFrame = new Promise<WebSocketResponse>(resolve => { onFirstFrame = resolve; });
    const extensions = new Map<string, WebSocketExtensionRegistration>();
    wireMobileConfirmationBridge({
      collectApprovalSurfaceIds: () => ['owner'],
      broadcast: message => { frames.push(message); onFirstFrame(message); return ['owner']; },
      registerExtension: registration => {
        extensions.set(registration.type, registration);
        return () => { extensions.delete(registration.type); };
      },
    });

    const bridge = ConfirmationService.getInstance().getWsApprovalBridge();
    expect(bridge).toBeTypeOf('function');
    const pending = bridge!({
      operation: 'Run command outside the workspace sandbox',
      filename: 'npm test > out.log 2>&1',
      toolName: 'bash',
      forcePrompt: true,
    });

    // Correct : la question part vers le téléphone AVANT toute décision.
    // Défaut : le pont se résout tout seul par un refus, sans aucune trame.
    const first = await Promise.race([
      pending.then(result => ({ kind: 'decided-without-user', result })),
      firstFrame.then(frame => ({ kind: 'prompt-sent', type: frame.type })),
    ]);
    expect(first).toEqual({ kind: 'prompt-sent', type: 'confirmation_required' });

    const payload = frames[0]!.payload as { id: string; summary: string };
    expect(payload.summary).toContain('out.log');

    const ctx: WebSocketExtensionContext = {
      connectionId: 'owner',
      // Fusion contestés-suite : la base exige la portée approvals pour répondre (b2ffdcc6d5f).
      principal: { scopes: ['tools', 'approvals'], loopback: true, secure: false, anonymousRemote: false },
      send: () => true, isBackpressured: () => false, onClose: () => () => {},
    };
    await extensions.get('confirmation_response')!.handle(ctx, { id: payload.id, approved: true }, {});
    await expect(pending).resolves.toEqual({ confirmed: true });
  });
});
