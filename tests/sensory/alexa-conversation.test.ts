import { describe, expect, it, vi } from 'vitest';
import { alexaReplyChannel, makeAlexaConversation, type AlexaReplyChannel } from '../../src/sensory/alexa-conversation.js';

describe('Alexa conversation channels', () => {
  const message = { requete: 'req-fictive', texte: 'Une question fictive', source: 'alexa:lisa-maison' as const };
  it.each< [AlexaReplyChannel, boolean, number, number] >([
    ['auto', true, 1, 0], ['auto', false, 0, 1], ['voice', false, 1, 0],
    ['telegram', true, 0, 1], ['both', true, 1, 1],
  ])('%s, presence/voice=%s: selected channels only', async (mode, active, voiceCount, telegramCount) => {
    const deps = {
      think: vi.fn(async () => 'Réponse fictive'), voiceActive: vi.fn(async () => active),
      speak: vi.fn(async () => true), telegram: vi.fn(async () => true),
      remember: vi.fn(async () => true),
    };
    await makeAlexaConversation(deps, mode)(message);
    const input = '[Message dicté à Alexa — source alexa:lisa-maison]\nUne question fictive';
    expect(deps.think).toHaveBeenCalledExactlyOnceWith(input);
    expect(deps.remember.mock.calls).toEqual([
      [{ role: 'user', content: input }, 'alexa:req-fictive:user'],
      [{ role: 'assistant', content: 'Réponse fictive' }, 'alexa:req-fictive:assistant'],
    ]);
    expect(deps.speak).toHaveBeenCalledTimes(voiceCount);
    expect(deps.telegram).toHaveBeenCalledTimes(telegramCount);
  });

  it('still attempts Telegram when voice delivery fails in both mode', async () => {
    const telegram = vi.fn(async () => true);
    const respond = makeAlexaConversation({
      think: async () => 'Réponse', voiceActive: async () => true,
      speak: async () => { throw new Error('audio absent'); }, telegram,
      remember: async () => {},
    }, 'both');
    await expect(respond(message)).rejects.toThrow('delivery failed');
    expect(telegram).toHaveBeenCalledExactlyOnceWith('Réponse');
  });

  it('defaults to auto and rejects an invalid mode', () => {
    expect(alexaReplyChannel({})).toBe('auto');
    expect(() => alexaReplyChannel({ CODEBUDDY_ALEXA_INBOX_REPLY_CHANNEL: 'typo' })).toThrow();
  });
});
