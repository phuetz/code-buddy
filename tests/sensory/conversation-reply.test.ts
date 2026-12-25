import { it, expect, vi, afterEach } from 'vitest';
import { conversationReply } from '../../src/sensory/conversation-reply.js';
import type { CodeBuddyClient, CodeBuddyMessage, CodeBuddyResponse } from '../../src/codebuddy/client.js';
import { logger } from '../../src/utils/logger.js';
const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Une question synthétique.' }];
const response = (content: string): CodeBuddyResponse => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
afterEach(() => vi.restoreAllMocks());
it('returns a real answer without another model call', async () => {
  const chat = vi.fn<CodeBuddyClient['chat']>().mockResolvedValue(response('Bonjour.'));
  expect(await conversationReply({ chat }, messages, new AbortController().signal)).toBe('Bonjour.');
  expect(chat).toHaveBeenCalledOnce();
});
it('retries an empty EOS once with the same deadline and unmodified history', async () => {
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const chat = vi.fn<CodeBuddyClient['chat']>().mockResolvedValueOnce(response('')).mockResolvedValue(response('Bonjour.'));
  const signal = new AbortController().signal;
  expect(await conversationReply({ chat }, messages, signal)).toBe('Bonjour.');
  expect(chat).toHaveBeenCalledTimes(2);
  expect(chat.mock.calls[1]![0].at(-1)!.content).toContain('réponse précédente était vide');
  expect(chat.mock.calls[0]![2]).toMatchObject({ signal, disableProviderFallback: true });
  expect(chat.mock.calls[1]![2]).toMatchObject({ signal });
  expect(messages[0]!.content).toBe('Une question synthétique.');
});
it('reports a second empty completion instead of silently losing the turn', async () => {
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const chat = vi.fn<CodeBuddyClient['chat']>().mockResolvedValue(response(''));
  await expect(conversationReply({ chat }, messages, new AbortController().signal)).rejects.toThrow('after one retry');
  expect(chat).toHaveBeenCalledTimes(2);
});
it('does not retry after manual cancellation', async () => {
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const abort = new AbortController();
  const chat = vi.fn<CodeBuddyClient['chat']>().mockImplementation(async () => { abort.abort(); return response(''); });
  await expect(conversationReply({ chat }, messages, abort.signal)).rejects.toThrow('interrupted');
  expect(chat).toHaveBeenCalledOnce();
});
