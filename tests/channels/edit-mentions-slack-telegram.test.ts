/**
 * Witness, not a fix: a Slack or Telegram edit must not turn on a mention
 * that the matching send leaves off. Discord needed `allowed_mentions` on the
 * PATCH (see discord-edit-mentions.test.ts); here the documented switches are:
 * - Slack: bare `@here` / `@name` are linked only with `link_names` (absent on
 *   chat.postMessage, default `none` on chat.update) or `parse: full`;
 * - Telegram: mention entities come from `parse_mode` (or `entities`), and
 *   editMessageText has no notification switch at all.
 * The edit body must therefore carry the same mention-relevant fields as the
 * send body, which these tests read from the real clients' requests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SlackChannel } from '../../src/channels/slack/client.js';
import { TelegramChannel } from '../../src/channels/telegram/client.js';

type Request = { method: string; body: Record<string, unknown> };

const TEXT = 'résumé : @here @channel @everyone <!channel> @alice';

describe('edits do not mention more than sends', () => {
  let requests: Request[];
  beforeEach(() => {
    requests = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
      requests.push({
        method: String(url).split('/').pop() ?? '',
        body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
      });
      return new Response(
        JSON.stringify({ ok: true, ts: '1700.1', channel: 'C1', result: { message_id: 7, date: 0, chat: { id: 1 } } }),
        { status: 200 },
      );
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('Slack chat.update links mentions no more than chat.postMessage', async () => {
    const slack = new SlackChannel({ type: 'slack', enabled: true, token: 'xoxb-test' } as never);
    await slack.send({ channelId: 'C1', content: TEXT } as never);
    await slack.updateMessage('C1', '1700.1', TEXT);

    const post = requests.find((r) => r.method === 'chat.postMessage')!;
    const update = requests.find((r) => r.method === 'chat.update')!;
    expect(update.body.text).toBe(post.body.text);
    for (const body of [post.body, update.body]) {
      expect(body).not.toHaveProperty('link_names');
      expect(body.parse).not.toBe('full');
    }
  });

  it('Telegram editMessageText parses entities exactly like sendMessage', async () => {
    const telegram = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:ABC' } as never);
    for (const parseMode of ['plain', 'html', 'markdown'] as const) {
      requests.length = 0;
      await telegram.send({ channelId: '1', content: TEXT, parseMode } as never);
      await telegram.editMessage('1', '7', TEXT, { parseMode });

      const send = requests.find((r) => r.method === 'sendMessage')!;
      const edit = requests.find((r) => r.method === 'editMessageText')!;
      expect(edit.body.text).toBe(send.body.text);
      expect(edit.body.parse_mode).toBe(send.body.parse_mode);
      expect(edit.body).not.toHaveProperty('entities');
    }
  });
});
