import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { TelegramChannel } from '../../src/channels/telegram/client.js';

const make = () => new TelegramChannel({ type: 'telegram', enabled: true, token: '123:fake' });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
function transport() {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => ({ json: async () => ({ ok: true, result: { message_id: 7 } }) }));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
describe('Telegram widgets transport', () => {
  it('fails closed when disabled, without a request', async () => {
    vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', '');
    const fetcher = transport();
    await expect(make().sendWidget('42', { html: '<b>run</b>' })).rejects.toThrow(/disabled/i);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('sends plain HTML and compact state and edits/answers separately', async () => {
    vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', 'true');
    const fetcher = transport(); const bot = make();
    await bot.sendWidget('42', { html: '<b>run</b>', chat_data: '{"step":1}' });
    await bot.editMessageWidgetData('42', 7, { chat_data: '{"step":2}' });
    await bot.answerWidgetQuery('q1', 'ok');
    expect(fetcher.mock.calls.map(c => String(c[0]).split('/').at(-1))).toEqual(['sendWidget', 'editMessageWidgetData', 'answerWidgetQuery']);
  });
  it('checks UTF-8, zlib9 and state before network access', async () => {
    vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', 'true');
    const fetcher = transport(); const bot = make();
    await expect(bot.sendWidget('42', { html: 'é'.repeat(17000) })).rejects.toThrow(/HTML.*bytes/i);
    await expect(bot.sendWidget('42', { html: randomBytes(6000).toString('hex') })).rejects.toThrow(/zlib/i);
    await expect(bot.sendWidget('42', { html: '<b>x</b>', chat_data: 'é'.repeat(513) })).rejects.toThrow(/chat_data/i);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it('keeps webhook updates opt-in and declines unsupported query types', async () => {
  const fetcher = transport(); const bot = make();
  const update = { update_id: 1, widget_query: { id: 'q', from: { id: 42, is_bot: false, first_name: 'Test' }, chat: { id: 42, type: 'private' as const }, message_id: 7, chat_instance: 't', type: { type: 'unsupported' }, data: 'x' } };
  vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', '');
  await bot.handleWebhook(update); expect(fetcher).not.toHaveBeenCalled();
  vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', 'true');
  await bot.handleWebhook(update);
  expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toEqual({ widget_query_id: 'q', data: 'Requête refusée' });
});
