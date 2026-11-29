import { afterEach, expect, it, vi } from 'vitest';
import { TelegramChannel } from '../../src/channels/telegram/client.js';
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });
it('refuses stranger, wrong message, replay and expired widget decisions', async () => {
  vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', 'true');
  const sent: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return { json: async () => ({ ok: true, result: { message_id: 9 } }) };
  }));
  const bot = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:fake' });
  const decide = vi.fn(async () => true);
  await bot.sendWidgetApproval('42', '42', Date.now() + 10000, decide);
  const id = JSON.parse(sent[0]!.chat_data as string).id;
  const query = async (qid: string, user: number, mid = 9) => bot.handleWebhook({ update_id: 1, widget_query: {
    id: qid, from: { id: user, is_bot: false, first_name: 'Test' }, chat: { id: 42, type: 'private' },
    message_id: mid, chat_instance: 'test', type: { type: 'data' }, data: `${id}:approve`,
  } });
  await query('stranger', 99); await query('wrong', 42, 10);
  expect(decide).not.toHaveBeenCalled();
  await query('valid', 42); await query('valid', 42); await query('replay', 42);
  expect(decide).toHaveBeenCalledTimes(1);
  sent.length = 0;
  await bot.sendWidgetApproval('42', '42', Date.now() - 1, decide);
  const expired = JSON.parse(sent[0]!.chat_data as string).id;
  await bot.handleWebhook({ update_id: 2, widget_query: { id: 'expired', from: { id: 42, is_bot: false, first_name: 'Test' }, chat: { id: 42, type: 'private' }, message_id: 9, chat_instance: 't', type: { type: 'data' }, data: `${expired}:approve` } });
  expect(decide).toHaveBeenCalledTimes(1);
});
it('keeps the old diff message when disabled or widget transport fails', async () => {
  const bot = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:fake' });
  const send = vi.spyOn(bot, 'send').mockResolvedValue({ success: true, messageId: '1' });
  const widget = vi.spyOn(bot, 'sendWidget').mockRejectedValue(new Error('unsupported'));
  vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', '');
  await bot.sendDiffPreview('42', '42', 1, []);
  const original = send.mock.calls[0]![0];
  expect(widget).not.toHaveBeenCalled();
  vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', 'true');
  await bot.sendDiffPreview('42', '42', 1, []);
  expect(widget).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[1]![0].content).toBe(original.content);
  expect(send.mock.calls[1]![0].buttons?.map(b => b.text)).toEqual(original.buttons?.map(b => b.text));
});
it('serializes simultaneous decisions and answers before slow application', async () => {
  vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', 'true');
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => { sent.push({ method: String(url).split('/').at(-1)!, params: JSON.parse(init.body) }); return { json: async () => ({ ok: true, result: { message_id: 9 } }) }; }));
  const bot = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:fake' });
  let release!: (value: boolean) => void;
  const decide = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
  await bot.sendWidgetApproval('42', '42', Date.now() + 10000, decide);
  const id = JSON.parse(sent[0]!.params.chat_data as string).id;
  const query = (qid: string) => bot.handleWebhook({ update_id: 1, widget_query: { id: qid, from: { id: 42, is_bot: false, first_name: 'T' }, chat: { id: 42, type: 'private' }, message_id: 9, chat_instance: 't', type: { type: 'data' }, data: `${id}:approve` } });
  const first = query('1');
  await vi.waitFor(() => expect(decide).toHaveBeenCalledTimes(1));
  expect(sent.some(s => s.method === 'answerWidgetQuery' && s.params.widget_query_id === '1')).toBe(true);
  await query('2'); expect(decide).toHaveBeenCalledTimes(1);
  release(true); await first;
});
