import { afterEach, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { TelegramChannel } from '../../src/channels/telegram/client.js';
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
it('keeps exact legacy request bytes when widgets are absent', async () => {
  vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', undefined);
  vi.stubEnv('TELEGRAM_API_BASE', 'http://127.0.0.1:19999');
  const calls: Array<{ method: string; body: string | undefined }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const method = url.split('/').at(-1)!;
    calls.push({ method, body: init.body as string | undefined });
    return { json: async () => ({ ok: true, result: method === 'getMe' ? { id: 123, is_bot: true, first_name: 'Test', username: 'test_bot' } : { message_id: 7 } }) };
  }));
  const bot = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:fake', webhookUrl: 'https://example.invalid/webhook', enhancedCommands: false });
  await bot.connect();
  await bot.send({ channelId: '42', content: 'Bonjour <test>', buttons: [{ type: 'callback', text: 'Oui', data: 'yes' }] });
  await bot.disconnect();
  const hook = calls.find(c => c.method === 'setWebhook');
  expect(hook?.body).toBe('{"url":"https://example.invalid/webhook","allowed_updates":["message","edited_message","callback_query"]}');
  expect(calls.some(c => c.method.toLowerCase().includes('widget'))).toBe(false);
  if (process.env.WIDGET_BASELINE_CAPTURE) writeFileSync(process.env.WIDGET_BASELINE_CAPTURE, JSON.stringify(calls, null, 2));
});
