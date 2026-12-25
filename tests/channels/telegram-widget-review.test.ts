import { afterEach, expect, it, vi } from 'vitest';
import { TelegramChannel } from '../../src/channels/telegram/client.js';
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
function setup() {
  vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', 'true');
  const bot = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:fake' });
  const sent = vi.spyOn(bot, 'sendWidget').mockResolvedValue({ message_id: 9, date: 1, chat: { id: 42, type: 'private' } });
  const edit = vi.spyOn(bot, 'editMessageWidgetData').mockResolvedValue(true);
  const answer = vi.spyOn(bot, 'answerWidgetQuery').mockResolvedValue(true);
  const query = (id: string, action: string, qid: string, user = 42, message = 9) => bot.handleWebhook({ update_id: 1, widget_query: {
    id: qid, from: { id: user, is_bot: false, first_name: 'QA' }, chat: { id: 42, type: 'private' }, message_id: message,
    chat_instance: 'qa', type: { type: 'data' }, data: `${id}:${action}`,
  } });
  return { bot, sent, edit, answer, query };
}
it('B1: exposes the operation privately to its owner, never in HTML/state, without an empty diff button', async () => {
  const { bot, sent, answer, query } = setup();
  const decide = vi.fn(async () => true);
  await bot.sendWidgetApproval('42', '42', Date.now() + 10000, decide, undefined,
    { toolName: 'bash', summary: 'Run command outside the workspace sandbox: npm test -- --runInBand' });
  const options = sent.mock.calls[0]![1]; const data = JSON.parse(options.chat_data!);
  expect(data.canViewDetails).toBe(true);
  expect(data.canViewDiff).toBe(false);
  expect(options.reply_markup!.inline_keyboard.flat().map(b => b.text)).toEqual(['Approuver', 'Refuser', 'Voir l’opération']);
  expect(JSON.stringify(options)).not.toContain('runInBand');
  await query(data.id, 'details', 'intruder', 99);
  expect(answer.mock.calls.at(-1)![1]).not.toContain('npm test');
  await query(data.id, 'details', 'owner');
  expect(answer.mock.calls.at(-1)![1]).toContain('npm test -- --runInBand');
  expect(decide).not.toHaveBeenCalled();
});
it('B2: expiry updates the bound card, outsiders cannot overwrite it, replay preserves the decision', async () => {
  const { bot, sent, edit, answer, query } = setup(); const decide = vi.fn(async () => true);
  await bot.sendWidgetApproval('42', '42', Date.now() - 1, decide);
  const expired = JSON.parse(sent.mock.calls[0]![1].chat_data!).id;
  await query(expired, 'approve', 'other', 99); await query(expired, 'approve', 'wrong', 42, 8);
  expect(edit).not.toHaveBeenCalled();
  await query(expired, 'approve', 'late');
  expect(answer).toHaveBeenLastCalledWith('late', 'Requête refusée ou expirée');
  expect(JSON.parse(edit.mock.calls.at(-1)![2].chat_data!)).toMatchObject({ status: 'Expirée', terminal: true });
  expect(decide).not.toHaveBeenCalled();
  await bot.sendWidgetApproval('42', '42', Date.now() + 10000, decide);
  const id = JSON.parse(sent.mock.calls[1]![1].chat_data!).id;
  await query(id, 'deny', 'deny'); await query(id, 'approve', 'replay');
  expect(decide).toHaveBeenCalledExactlyOnceWith(false);
  expect(JSON.parse(edit.mock.calls.at(-1)![2].chat_data!)).toMatchObject({ status: 'Refusé', terminal: true, notice: 'Requête refusée ou expirée' });
});
it('keeps secrets out of private answers and falls back instead of truncating a long operation', async () => {
  const { bot, sent, edit, answer, query } = setup();
  await bot.sendWidgetApproval('42', '42', Date.now() + 10000, async () => true, undefined,
    { toolName: 'bash', summary: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456" https://example.test' });
  const id = JSON.parse(sent.mock.calls[0]![1].chat_data!).id;
  await query(id, 'details', 'private');
  expect(answer.mock.calls.at(-1)![1]).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
  expect(JSON.stringify(edit.mock.calls)).not.toContain('curl');
  expect(await bot.sendWidgetApproval('42', '42', Date.now() + 10000, async () => true, undefined,
    { toolName: 'bash', summary: 'é'.repeat(1024) })).toBe(false);
  expect(sent).toHaveBeenCalledTimes(1);
});
