/**
 * Opt-in progressive channel replies (`CODEBUDDY_CHANNEL_STREAM_EDITS=true`).
 *
 * The editor turns the agent's streamed events into one channel message that
 * is edited in place. Contract locked here, against fake platform clients:
 * - at most one platform operation every 1.5 s (preview send, edits, final);
 * - previews never exceed the platform limit (Telegram, Discord, Slack);
 * - the final message carries exactly the text it is given;
 * - a failed edit removes the preview and hands delivery back to the caller.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ChannelStreamEditor,
  CHANNEL_STREAM_EDIT_MIN_INTERVAL_MS,
  CHANNEL_STREAM_PREVIEW_LIMITS,
  createChannelStreamEditTarget,
  isChannelStreamEditsEnabled,
  type ChannelStreamEditTarget,
} from '../../src/channels/stream-edits.js';
import { splitDiscordContent } from '../../src/channels/discord/split-content.js';
import { DiscordChannel } from '../../src/channels/discord/client.js';

type Op = { kind: 'send' | 'edit' | 'remove' | 'extra'; at: number; text?: string; parseMode?: string };

function fakeTarget(platform: 'telegram' | 'discord' | 'slack', overrides: Partial<ChannelStreamEditTarget> = {}) {
  const ops: Op[] = [];
  const target: ChannelStreamEditTarget = {
    platform,
    sendPreview: vi.fn(async (text: string) => {
      ops.push({ kind: 'send', at: Date.now(), text });
      return 'preview-1';
    }),
    edit: vi.fn(async (_id: string, text: string, parseMode?: 'html' | 'plain' | 'markdown') => {
      ops.push({ kind: 'edit', at: Date.now(), text, ...(parseMode ? { parseMode } : {}) });
    }),
    remove: vi.fn(async () => {
      ops.push({ kind: 'remove', at: Date.now() });
    }),
    sendExtra: vi.fn(async (text: string) => {
      ops.push({ kind: 'extra', at: Date.now(), text });
      return { success: true, messageId: `extra-${ops.length}`, timestamp: new Date() };
    }),
    ...overrides,
  };
  return { target, ops };
}

async function feed(editor: ChannelStreamEditor, pieces: string[], stepMs: number) {
  for (const piece of pieces) {
    editor.observe({ type: 'content', content: piece });
    await vi.advanceTimersByTimeAsync(stepMs);
  }
}

describe('ChannelStreamEditor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-29T10:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('spaces every platform operation by at least 1.5 s, the final edit included', async () => {
    const { target, ops } = fakeTarget('telegram');
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    const pieces = Array.from({ length: 40 }, (_, index) => `mot${index} `);

    await feed(editor, pieces, 100);
    const committing = editor.commit('Réponse finale.', 'html');
    await vi.advanceTimersByTimeAsync(CHANNEL_STREAM_EDIT_MIN_INTERVAL_MS);
    const result = await committing;

    expect(result?.success).toBe(true);
    expect(CHANNEL_STREAM_EDIT_MIN_INTERVAL_MS).toBe(1500);
    expect(ops[0]?.kind).toBe('send');
    expect(ops.filter((op) => op.kind === 'edit').length).toBeGreaterThanOrEqual(2);
    for (let index = 1; index < ops.length; index++) {
      expect(ops[index]!.at - ops[index - 1]!.at).toBeGreaterThanOrEqual(1500);
    }
    // 40 fragments over 4 s cannot produce more than one operation per 1.5 s.
    expect(ops.length).toBeLessThanOrEqual(5);
    expect(ops.at(-1)).toMatchObject({ kind: 'edit', text: 'Réponse finale.', parseMode: 'html' });
  });

  it('waits 1.5 s after a slow operation completes, so the platform never sees two closer', async () => {
    const spans: Array<{ start: number; end: number }> = [];
    const slow = async () => {
      const span = { start: Date.now(), end: 0 };
      await new Promise((resolve) => setTimeout(resolve, 1000));
      span.end = Date.now();
      spans.push(span);
    };
    const { target } = fakeTarget('telegram', {
      sendPreview: vi.fn(async () => { await slow(); return 'preview-1'; }),
      edit: vi.fn(async () => { await slow(); }),
    });
    const editor = new ChannelStreamEditor(target, { mode: 'text' });

    await feed(editor, Array.from({ length: 30 }, (_, index) => `mot${index} `), 200);
    const committing = editor.commit('Réponse finale.', 'html');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(committing).resolves.toMatchObject({ success: true });

    expect(spans.length).toBeGreaterThanOrEqual(3);
    for (let index = 1; index < spans.length; index++) {
      expect(spans[index]!.start - spans[index - 1]!.end).toBeGreaterThanOrEqual(1500);
    }
  });

  it('keeps one operation in flight and never re-sends an unchanged preview', async () => {
    let release: (() => void) | undefined;
    const { target, ops } = fakeTarget('discord', {
      sendPreview: vi.fn(async (text: string) => {
        ops.push({ kind: 'send', at: Date.now(), text });
        await new Promise<void>((resolve) => { release = resolve; });
        return 'preview-1';
      }),
    });
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    editor.observe({ type: 'content', content: 'Bonjour' });
    await vi.advanceTimersByTimeAsync(5_000);
    editor.observe({ type: 'content', content: ' à tous' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ops).toHaveLength(1);
    release?.();
    await vi.advanceTimersByTimeAsync(5_000);
    editor.observe({ type: 'token_count', tokenCount: 12 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ops.map((op) => op.text)).toEqual(['Bonjour', 'Bonjour à tous']);
  });

  it.each([
    ['telegram', 4096],
    ['discord', 2000],
    ['slack', 4000],
  ] as const)('bounds the %s preview to %i characters', async (platform, limit) => {
    expect(CHANNEL_STREAM_PREVIEW_LIMITS[platform]).toBe(limit);
    const { target, ops } = fakeTarget(platform);
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    await feed(editor, Array.from({ length: 12 }, () => 'x'.repeat(500)), 1_600);

    const previews = ops.filter((op) => op.kind === 'send' || op.kind === 'edit');
    expect(previews.length).toBeGreaterThan(1);
    for (const preview of previews) {
      expect(preview.text!.length).toBeLessThanOrEqual(limit);
    }
    expect(previews.at(-1)!.text!.endsWith('…')).toBe(true);
  });

  it('edits the preview into exactly the final text it is given', async () => {
    const { target, ops } = fakeTarget('slack');
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    await feed(editor, ['Brouillon ', 'en cours'], 2_000);
    const finalText = `${'Ligne finale. '.repeat(400)}FIN`;
    const committing = editor.commit(finalText);
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(committing).resolves.toMatchObject({ success: true, messageId: 'preview-1' });
    expect(ops.at(-1)).toEqual({ kind: 'edit', at: expect.any(Number), text: finalText });
  });

  it('splits a long Discord final exactly like the Discord client send would', async () => {
    const { target, ops } = fakeTarget('discord');
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    await feed(editor, ['Début'], 2_000);
    const finalText = Array.from({ length: 90 }, (_, index) => `Paragraphe ${index} : ${'mot '.repeat(10)}`).join('\n');
    const committing = editor.commit(finalText);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(committing).resolves.toMatchObject({ success: true });

    const expected = splitDiscordContent(finalText);
    expect(expected.length).toBeGreaterThan(1);
    const delivered = ops.slice(1).filter((op) => op.kind === 'edit' || op.kind === 'extra').slice(-expected.length);
    expect(delivered.map((op) => op.kind)).toEqual(['edit', ...expected.slice(1).map(() => 'extra')]);
    expect(delivered.map((op) => op.text)).toEqual(expected);
  });

  it('removes the preview and hands back the delivery when the final edit fails', async () => {
    const edit = vi.fn(async () => { throw new Error('Bad Request: message to edit not found'); });
    const { target, ops } = fakeTarget('telegram', { edit });
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    await feed(editor, ['Bonjour'], 100);
    const committing = editor.commit('<b>Final</b>', 'html');
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(committing).resolves.toBeNull();
    expect(edit).toHaveBeenCalledWith('preview-1', '<b>Final</b>', 'html');
    expect(target.remove).toHaveBeenCalledWith('preview-1');
    expect(ops.at(-1)?.kind).toBe('remove');
  });

  it('stops editing after a mid-stream failure and falls back at the end', async () => {
    const edit = vi.fn(async () => { throw new Error('429 Too Many Requests'); });
    const { target } = fakeTarget('discord', { edit });
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    await feed(editor, ['un ', 'deux ', 'trois ', 'quatre'], 2_000);
    expect(edit).toHaveBeenCalledTimes(1);

    await expect(editor.commit('Final')).resolves.toBeNull();
    expect(edit).toHaveBeenCalledTimes(1);
    expect(target.remove).toHaveBeenCalledWith('preview-1');
  });

  it('hands back the delivery when the preview could not be sent at all', async () => {
    const { target } = fakeTarget('slack', {
      sendPreview: vi.fn(async () => undefined),
    });
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    await feed(editor, ['Bonjour'], 2_000);
    await expect(editor.commit('Final')).resolves.toBeNull();
    expect(target.edit).not.toHaveBeenCalled();
    expect(target.remove).not.toHaveBeenCalled();
  });

  it('does not edit a Telegram preview into a final over the platform limit', async () => {
    const { target } = fakeTarget('telegram');
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    await feed(editor, ['Bonjour'], 2_000);
    await expect(editor.commit('y'.repeat(4097))).resolves.toBeNull();
    expect(target.edit).not.toHaveBeenCalled();
    expect(target.remove).toHaveBeenCalledWith('preview-1');
  });

  it('progress mode shows an honest indicator and never the unguarded text', async () => {
    const { target, ops } = fakeTarget('telegram');
    const editor = new ChannelStreamEditor(target, { mode: 'progress' });
    editor.observe({ type: 'content', content: 'TEXTE_NON_GARDE' });
    await vi.advanceTimersByTimeAsync(2_000);
    editor.observe({
      type: 'tool_calls',
      toolCalls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{}' } }],
    });
    await vi.advanceTimersByTimeAsync(2_000);
    editor.observe({ type: 'content', content: ' ENCORE_NON_GARDE' });
    await vi.advanceTimersByTimeAsync(2_000);

    const shown = ops.map((op) => op.text ?? '');
    expect(shown.join('\n')).not.toContain('NON_GARDE');
    expect(shown[0]).toContain('Réponse en préparation');
    expect(shown.some((text) => text.includes('web_search'))).toBe(true);
  });

  it('text mode drops a tool preamble, which is never part of the final reply', async () => {
    const { target, ops } = fakeTarget('discord');
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    editor.observe({ type: 'content', content: 'Je vais chercher.' });
    await vi.advanceTimersByTimeAsync(2_000);
    editor.observe({
      type: 'tool_calls',
      toolCalls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{}' } }],
    });
    await vi.advanceTimersByTimeAsync(2_000);
    editor.observe({ type: 'content', content: 'Voici le résultat' });
    await vi.advanceTimersByTimeAsync(2_000);

    expect(ops.map((op) => op.text)).toEqual([
      'Je vais chercher.',
      expect.stringContaining('web_search'),
      'Voici le résultat',
    ]);
  });

  it('never previews a raw agent failure message', async () => {
    const { target, ops } = fakeTarget('slack');
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    editor.observe({ type: 'content', content: 'Sorry, I encountered an error: 401 invalid key sk-test' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ops.map((op) => op.text ?? '').join('\n')).not.toContain('Sorry, I encountered an error');
  });

  it('never previews the engine usage footer or context notices, which are not part of the reply', async () => {
    const { target, ops } = fakeTarget('discord');
    const editor = new ChannelStreamEditor(target, { mode: 'text' });
    editor.observe({ type: 'content', content: 'Voici la réponse' });
    await vi.advanceTimersByTimeAsync(2_000);
    editor.observe({ type: 'content', content: '\n[tokens: 500 in / 50 out | cost: $0.0023]' });
    await vi.advanceTimersByTimeAsync(2_000);
    editor.observe({ type: 'content', content: '\n🟢 Context Notice: You have used 50.9% of your total context (13,863/27,238 tokens)\n' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ops.map((op) => op.text ?? '').join('\n')).not.toMatch(/\[tokens:|Context Notice:/);
    expect(ops.map((op) => op.text)).toEqual(['Voici la réponse']);
  });

  it('discard removes the preview once the in-flight operation settles', async () => {
    const { target } = fakeTarget('telegram');
    const editor = new ChannelStreamEditor(target, { mode: 'progress' });
    editor.observe({ type: 'token_count', tokenCount: 1 });
    await editor.discard();
    expect(target.remove).toHaveBeenCalledWith('preview-1');
    editor.observe({ type: 'content', content: 'tard' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(target.edit).not.toHaveBeenCalled();
  });
});

describe('createChannelStreamEditTarget', () => {
  it('is off unless CODEBUDDY_CHANNEL_STREAM_EDITS is exactly true', () => {
    expect(isChannelStreamEditsEnabled({})).toBe(false);
    expect(isChannelStreamEditsEnabled({ CODEBUDDY_CHANNEL_STREAM_EDITS: '1' })).toBe(false);
    expect(isChannelStreamEditsEnabled({ CODEBUDDY_CHANNEL_STREAM_EDITS: 'true' })).toBe(true);
  });

  it('uses the Telegram edit API, plain previews, and treats "not modified" as success', async () => {
    const channel = {
      type: 'telegram',
      send: vi.fn().mockResolvedValue({ success: true, messageId: '77', timestamp: new Date() }),
      editMessage: vi.fn().mockRejectedValue(
        new Error('Telegram API error: Bad Request: message is not modified (400)'),
      ),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
    };
    const target = createChannelStreamEditTarget(channel, 'chat-1', 'in-9')!;
    expect(target.platform).toBe('telegram');
    await expect(target.sendPreview('Bonjour')).resolves.toBe('77');
    expect(channel.send).toHaveBeenCalledWith({
      channelId: 'chat-1',
      content: 'Bonjour',
      ephemeral: true,
      parseMode: 'plain',
      replyTo: 'in-9',
    });
    await expect(target.edit('77', '<b>x</b>', 'html')).resolves.toBeUndefined();
    expect(channel.editMessage).toHaveBeenCalledWith('chat-1', '77', '<b>x</b>', { parseMode: 'html' });
    await target.remove('77');
    expect(channel.deleteMessage).toHaveBeenCalledWith('chat-1', '77');
  });

  it('uses the Discord edit API, mentions off, through the real client', async () => {
    // A fake client would only freeze the call; the protection lives in the
    // PATCH body, so read what the real DiscordChannel puts on the wire.
    const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      requests.push({
        method: init?.method ?? 'GET',
        url: String(url),
        body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
      });
      return new Response(JSON.stringify({ id: 'd1' }), { status: 200 });
    }));
    try {
      const discord = new DiscordChannel({ type: 'discord', enabled: true, token: 'x' } as never);
      const discordTarget = createChannelStreamEditTarget(discord, 'chan', 'in')!;
      await discordTarget.edit('d1', 'texte @everyone');
      expect(requests[0]).toMatchObject({
        method: 'PATCH',
        body: { content: 'texte @everyone', allowed_mentions: { parse: [] } },
      });
      expect(requests[0]?.url).toMatch(/\/channels\/chan\/messages\/d1$/);
      await discordTarget.sendExtra('suite');
      expect(requests[1]).toMatchObject({
        method: 'POST',
        body: { content: 'suite', allowed_mentions: { parse: [] } },
      });
      expect(requests[1]?.body.message_reference).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses the Slack update API', async () => {
    const slack = {
      type: 'slack',
      send: vi.fn().mockResolvedValue({ success: true, messageId: '1700.1', timestamp: new Date() }),
      updateMessage: vi.fn().mockResolvedValue(undefined),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
    };
    const slackTarget = createChannelStreamEditTarget(slack, 'C1', '1699.9')!;
    await expect(slackTarget.sendPreview('Bonjour')).resolves.toBe('1700.1');
    expect(slack.send).toHaveBeenCalledWith({ channelId: 'C1', content: 'Bonjour', ephemeral: true, replyTo: '1699.9' });
    await slackTarget.edit('1700.1', 'texte');
    expect(slack.updateMessage).toHaveBeenCalledWith('C1', '1700.1', 'texte', undefined);
  });

  it('returns null for a channel without an edit API or an unsupported platform', () => {
    expect(createChannelStreamEditTarget({ type: 'telegram', send: vi.fn() }, 'c', 'r')).toBeNull();
    expect(createChannelStreamEditTarget({
      type: 'whatsapp', send: vi.fn(), editMessage: vi.fn(), deleteMessage: vi.fn(),
    }, 'c', 'r')).toBeNull();
  });
});
