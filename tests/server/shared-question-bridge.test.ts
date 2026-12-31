import { mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { wireMobileConfirmationBridge, unwireMobileConfirmationBridge } from '../../src/server/websocket/confirmation-bridge.js';
import { closeSharedQuestionHub, getSharedQuestionHub } from '../../src/server/questions/runtime.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import type { WebSocketExtensionContext, WebSocketExtensionRegistration } from '../../src/server/websocket/handler.js';
import type { WebSocketResponse } from '../../src/server/types.js';

let root: string;
afterEach(async () => {
  unwireMobileConfirmationBridge();
  await closeSharedQuestionHub();
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});
async function setup(enabled: boolean) {
  root = await mkdtemp(path.join(os.tmpdir(), 'shared-bridge-'));
  vi.stubEnv('CODEBUDDY_ALEXA_QUESTIONS', enabled ? 'true' : 'false');
  vi.stubEnv('CODEBUDDY_ALEXA_QUESTIONS_PATH', path.join(root, 'questions.json'));
  const frames: WebSocketResponse[] = [];
  const extensions = new Map<string, WebSocketExtensionRegistration>();
  wireMobileConfirmationBridge({ collectApprovalSurfaceIds: () => ['owner'],
    broadcast: message => { frames.push(message); return ['owner']; },
    registerExtension: registration => { extensions.set(registration.type, registration); return () => { extensions.delete(registration.type); }; } });
  return { frames, extensions };
}
const options = { operation: 'write', filename: 'temoin.txt', toolName: 'write_file', forcePrompt: true };
const waitFor = async (predicate: () => boolean) => {
  const end = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('Bridge timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};
describe('pont partagé opt-in', () => {
  it('préserve le pont et le payload historique après révocation des autorisations, sans créer de fichier', async () => {
    const { frames, extensions } = await setup(false);
    ConfirmationService.getInstance().clearSessionApprovals();
    const promise = ConfirmationService.getInstance().getWsApprovalBridge()!(options);
    await waitFor(() => frames.length === 1);
    const body = frames[0]!.payload as { id: string };
    expect(body).toEqual({ id: body.id, tool: 'write_file', summary: 'write: temoin.txt', risk: 'medium' });
    expect(extensions.has('questions_pending')).toBe(false);
    const ctx: WebSocketExtensionContext = { connectionId: 'owner', principal: { scopes: ['tools', 'approvals'], loopback: true,
      secure: false, anonymousRemote: false }, send: () => true, isBackpressured: () => false, onClose: () => () => {} };
    await extensions.get('confirmation_response')!.handle(ctx, { id: body.id, approved: false }, {});
    await expect(promise).resolves.toEqual({ confirmed: false });
    expect(frames.length).toBe(1);
    expect(await stat(path.join(root, 'questions.json')).then(() => true, () => false)).toBe(false);
  });
  it('rend la réponse donnée avant que le pont n’attende la question', async () => {
    vi.stubEnv('CODEBUDDY_MOBILE_CONFIRM_TIMEOUT_MS', '300');
    await setup(true);
    const hub = getSharedQuestionHub();
    const publish = hub.publish.bind(hub);
    vi.spyOn(hub, 'publish').mockImplementation(async (input) => {
      const question = await publish(input);
      await hub.answer(question.id, question.choix[0]!.id, 'android');
      return question;
    });
    await expect(ConfirmationService.getInstance().getWsApprovalBridge()!(options)).resolves.toEqual({ confirmed: true });
  });
  it('exige authentification, portée tools et socket destinataire, même avec un id valide', async () => {
    const { frames, extensions } = await setup(true);
    const promise = ConfirmationService.getInstance().getWsApprovalBridge()!(options);
    await waitFor(() => frames.length === 1);
    const id = (frames[0]!.payload as { id: string }).id;
    const errors: WebSocketResponse[] = [];
    const context = (connectionId: string, scopes: string[], anonymousRemote = false): WebSocketExtensionContext => ({
      connectionId, principal: { scopes, loopback: true, secure: false, anonymousRemote },
      send: message => { errors.push(message); return true; }, isBackpressured: () => false, onClose: () => () => {} });
    const handle = extensions.get('confirmation_response')!.handle;
    for (const ctx of [context('owner', [], true), context('owner', ['chat']), context('intruder', ['tools'])]) {
      await handle(ctx, { id, approved: true }, {});
    }
    expect(errors.map(frame => frame.error?.code)).toEqual(['UNAUTHORIZED', 'FORBIDDEN', 'FORBIDDEN']);
    expect(frames.length).toBe(1);
    await handle(context('owner', ['tools', 'approvals']), { id, approved: false }, {});
    await expect(promise).resolves.toEqual({ confirmed: false });
    expect(frames[1]!.type).toBe('confirmation_resolved');
    await handle(context('owner', ['tools', 'approvals']), { id, approved: true }, {});
    expect(errors.at(-1)?.error?.code).toBe('ALREADY_ANSWERED');
  });
});
