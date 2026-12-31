import { afterEach, expect, it, vi } from 'vitest';
import { listenFakeTelegram } from '../fixtures/telegram/fake-telegram.mjs';
import { TelegramChannel } from '../../src/channels/telegram/client.js';
afterEach(() => { vi.unstubAllEnvs(); });
// The loopback fixture moved to tests/fixtures/telegram (integration 19/11);
// the widget methods are served there.
it('serializes widget API requests through the loopback fake Telegram server', async () => {
  const fake = await listenFakeTelegram({ token: '123:fake' });
  vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', 'true');
  vi.stubEnv('TELEGRAM_API_BASE', fake.base);
  try {
    const bot = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:fake' });
    const message = await bot.sendWidget('42', { html: '<b>run</b>', chat_data: '{"step":0}' });
    await bot.editMessageWidgetData('42', message.message_id, { chat_data: '{"step":1}' });
    await bot.answerWidgetQuery('q1', 'ok');
    expect(fake.state.outbound.map((row: { method: string }) => row.method)).toEqual(['sendWidget', 'editMessageWidgetData', 'answerWidgetQuery']);
    expect(fake.state.outbound[1]).toMatchObject({ chat_id: '42', message_id: message.message_id, chat_data: '{"step":1}' });
    expect(fake.state.journal.map((row: { apiMethod: string }) => row.apiMethod)).toEqual(['sendWidget', 'editMessageWidgetData', 'answerWidgetQuery']);
  } finally { await fake.close(); }
});
