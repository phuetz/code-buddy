import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAlexaConversation } from '../../src/sensory/alexa-conversation.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  makeHybrid: vi.fn(), think: vi.fn(), dispose: vi.fn(), say: vi.fn(),
  readiness: vi.fn(), presence: vi.fn(), remember: vi.fn(), send: vi.fn(), alert: vi.fn(),
  active: vi.fn(), history: vi.fn(),
  config: { target: undefined as undefined | { channel: string; channelId: string; threadId?: string } },
}));
vi.mock('../../src/sensory/hybrid-reply.js', () => ({
  makeHybridReply: mocks.makeHybrid,
  classifyLisaIntrospection: (text: string) => text.includes('inspecte') ? {} : null,
}));
vi.mock('../../src/sensory/voice-loop.js', () => ({ describeVoiceReadiness: mocks.readiness, sayNow: mocks.say }));
vi.mock('../../src/conversation/cross-channel-bridge.js', () => ({
  getCrossChannelConversationBridge: () => ({
    isActive: mocks.active, history: mocks.history, config: mocks.config,
    recordTargetChannelTurnDurably: mocks.remember,
  }),
}));
vi.mock('../../src/channels/core.js', () => ({ getChannelManager: () => ({ send: mocks.send }) }));
vi.mock('../../src/memory/presence-injector.js', () => ({ readPresenceContext: mocks.presence }));
vi.mock('../../src/sensory/alert.js', () => ({ sendTelegramAlert: mocks.alert }));

describe('Alexa uses the existing voice brain and delivery adapters', () => {
  const message = { requete: 'fixture', texte: 'Question fictive', source: 'alexa:lisa-maison' as const };
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.makeHybrid.mockReturnValue(Object.assign(mocks.think, { dispose: mocks.dispose }));
    mocks.think.mockResolvedValue('Réponse de test');
    mocks.readiness.mockReturnValue({ act: true, permissionMode: 'default' });
    mocks.active.mockReturnValue(true);
    mocks.history.mockReturnValue([{ role: 'user', content: 'Ancien tour fictif' }]);
    mocks.presence.mockResolvedValue({ hasMatch: true });
    mocks.say.mockResolvedValue(true);
    mocks.send.mockResolvedValue({ success: true });
    mocks.alert.mockResolvedValue(true);
    mocks.remember.mockResolvedValue(true);
    mocks.config.target = { channel: 'telegram', channelId: 'fixture-owner' };
    vi.stubEnv('CODEBUDDY_ALEXA_INBOX_REPLY_CHANNEL', 'auto');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('inherits ACT permissions, shared memory and uses only local speech in presence', async () => {
    const runtime = await createAlexaConversation(() => true);
    const options = mocks.makeHybrid.mock.calls[0]?.[0];
    expect(options.permissionMode).toBe('default');
    expect(options.ack).toBeUndefined();
    expect(options.sharedHistory()).toEqual([{ role: 'user', content: 'Ancien tour fictif' }]);
    await runtime.respond(message);
    expect(mocks.say).toHaveBeenCalledExactlyOnceWith('Réponse de test', { phoneDelivery: 'never' });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.remember).toHaveBeenCalledTimes(2);
    runtime.dispose();
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
  });

  it('wires the separate terminal opt-in without changing the generated answer or channels', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'alexa-runtime-'));
    try {
      const path = join(directory, 'reponses.jsonl');
      vi.stubEnv('CODEBUDDY_ALEXA_RESPONSES', 'true');
      vi.stubEnv('CODEBUDDY_ALEXA_RESPONSES_PATH', path);
      const runtime = await createAlexaConversation(() => true);
      await runtime.respond(message);
      const written = JSON.parse((await readFile(path, 'utf8')).trim());
      expect(written).toEqual({ fixture: { texte: 'Réponse de test', ordre: 1 } });
      expect(mocks.think).toHaveBeenCalledTimes(1);
      expect(mocks.say).toHaveBeenCalledExactlyOnceWith('Réponse de test', { phoneDelivery: 'never' });
      runtime.dispose();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('keeps the non-ACT introspection-only classifier in plan mode', async () => {
    mocks.readiness.mockReturnValue({ act: false });
    const runtime = await createAlexaConversation(() => false);
    const options = mocks.makeHybrid.mock.calls[0]?.[0];
    expect(options.permissionMode).toBe('plan');
    expect(options.classify('modifie un fichier')).toBe(false);
    expect(options.classify('inspecte ta version')).toBe(true);
    await runtime.respond(message);
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith('telegram', {
      channelId: 'fixture-owner', content: 'Réponse de test', contentType: 'text', parseMode: 'plain',
    });
    expect(mocks.say).not.toHaveBeenCalled();
  });

  it.each([false, undefined])('uses Telegram when a presence match is %s', async (hasMatch) => {
    mocks.presence.mockResolvedValue({ hasMatch });
    const runtime = await createAlexaConversation(() => true);
    await runtime.respond(message);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.say).not.toHaveBeenCalled();
  });

  it('uses the existing alert when no linked channel exists', async () => {
    mocks.config.target = undefined;
    const runtime = await createAlexaConversation(() => false);
    await runtime.respond(message);
    expect(mocks.alert).toHaveBeenCalledExactlyOnceWith('Réponse de test');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('does not redirect a failed linked send to a different alert chat', async () => {
    mocks.send.mockResolvedValue({ success: false });
    vi.stubEnv('CODEBUDDY_SENSORY_ALERT_CHAT', 'different-fixture-chat');
    const runtime = await createAlexaConversation(() => false);
    await expect(runtime.respond(message)).rejects.toThrow('delivery failed');
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it('falls back only to the same preconfigured alert chat', async () => {
    mocks.send.mockResolvedValue({ success: false });
    vi.stubEnv('CODEBUDDY_SENSORY_ALERT_CHAT', 'fixture-owner');
    const runtime = await createAlexaConversation(() => false);
    await runtime.respond(message);
    expect(mocks.alert).toHaveBeenCalledExactlyOnceWith('Réponse de test');
  });
});
