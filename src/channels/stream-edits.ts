/**
 * Progressive channel replies by message edits — opt-in with
 * `CODEBUDDY_CHANNEL_STREAM_EDITS=true` (off ⇒ channels behave exactly as before).
 *
 * The agent's streamed events become ONE platform message that is edited in
 * place, then edited a last time into the final reply. Contract:
 * - at most one platform operation (preview send, edit, final edit) every
 *   1.5 s, and never two in flight;
 * - previews never exceed the platform limit (Telegram 4096, Discord 2000,
 *   Slack 4000 characters); the final follows the same split as today;
 * - the final message carries exactly the text the caller would have sent;
 * - any failed edit removes the preview (best effort) and hands delivery
 *   back to the caller, which then sends exactly as it does today.
 *
 * Two modes. `text` previews the model's own text: the events are the
 * engine's `content` deltas, already sanitized with state (a `<think>` block
 * split across fragments never reaches them); the preview is re-sanitized as
 * a second line of defence, a tool preamble is dropped as soon as tools
 * follow (it is never part of the final reply), and a raw agent failure is
 * never shown. `progress` shows only an honest indicator: it is used when the
 * channel guards (semantic review, relationship safety, limits contract)
 * apply to the whole reply, so no unguarded text can leave before them.
 */
import type { StreamingChunk } from '../agent/types.js';
import type { DeliveryResult, OutboundMessage } from './core.js';
import { splitDiscordContent } from './discord/split-content.js';
import { sanitizeModelOutput, stripInvisibleChars } from '../utils/output-sanitizer.js';
import { isInternalStreamContent } from '../utils/internal-stream-content.js';
import { getChannelPolicy } from './streaming-policy.js';
import { logger } from '../utils/logger.js';

export type StreamEditPlatform = 'telegram' | 'discord' | 'slack';
export type StreamEditMode = 'text' | 'progress';
export type StreamEditParseMode = 'html' | 'plain' | 'markdown';

/** Minimum spacing between two platform operations on the preview message. */
export const CHANNEL_STREAM_EDIT_MIN_INTERVAL_MS = 1500;

/** Largest preview, in UTF-16 code units, each platform accepts in one message. */
export const CHANNEL_STREAM_PREVIEW_LIMITS: Readonly<Record<StreamEditPlatform, number>> = {
  telegram: 4096,
  discord: 2000,
  slack: 4000,
};

/** Largest final text a single Telegram edit can carry (Discord splits, Slack sends whole). */
const TELEGRAM_FINAL_LIMIT = 4096;

const PROGRESS_TEXT = '⏳ Réponse en préparation…';
const AGENT_FAILURE_PREFIX = /^Sorry, I encountered an error:/i;
/** The executor ends a turn with a usage footer chunk that never reaches the reply. */
const USAGE_FOOTER_CHUNK = /^\s*\[tokens: [^\]]*\]\s*$/;

export function isChannelStreamEditsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEBUDDY_SECRET_BOUNDARY !== 'true' && env.CODEBUDDY_CHANNEL_STREAM_EDITS === 'true';
}

/** Platform operations the editor needs; built from a channel by duck typing. */
export interface ChannelStreamEditTarget {
  readonly platform: StreamEditPlatform;
  /** Post the preview message; resolves to its id, or undefined if not posted. */
  sendPreview(text: string): Promise<string | undefined>;
  /** Replace the preview text. Rejects when the platform refused the edit. */
  edit(messageId: string, text: string, parseMode?: StreamEditParseMode): Promise<void>;
  remove(messageId: string): Promise<void>;
  /** Post a follow-up chunk of the final reply (Discord overflow). */
  sendExtra(text: string): Promise<DeliveryResult>;
}

type ChannelLike = {
  type?: unknown;
  send?: (message: OutboundMessage) => Promise<DeliveryResult>;
  editMessage?: (...args: never[]) => Promise<unknown>;
  updateMessage?: (...args: never[]) => Promise<unknown>;
  deleteMessage?: (...args: never[]) => Promise<unknown>;
};

/**
 * Build the edit target for a Telegram, Discord or Slack channel. Returns null
 * when the platform is not supported or the channel lacks send/edit/delete, so
 * the caller keeps today's delivery untouched.
 */
export function createChannelStreamEditTarget(
  channel: unknown,
  channelId: string,
  replyTo?: string,
): ChannelStreamEditTarget | null {
  if (!channel || typeof channel !== 'object') return null;
  const candidate = channel as ChannelLike;
  const platform = candidate.type;
  if (platform !== 'telegram' && platform !== 'discord' && platform !== 'slack') return null;
  const editFn = platform === 'slack' ? candidate.updateMessage : candidate.editMessage;
  if (
    typeof candidate.send !== 'function' ||
    typeof editFn !== 'function' ||
    typeof candidate.deleteMessage !== 'function'
  ) {
    return null;
  }
  const send = candidate.send.bind(channel) as (message: OutboundMessage) => Promise<DeliveryResult>;
  const edit = editFn.bind(channel) as (...args: unknown[]) => Promise<unknown>;
  const remove = candidate.deleteMessage.bind(channel) as (...args: unknown[]) => Promise<unknown>;

  return {
    platform,
    async sendPreview(text) {
      const result = await send({
        channelId,
        content: text,
        ephemeral: true,
        ...(platform === 'telegram' ? { parseMode: 'plain' as const } : {}),
        ...(replyTo ? { replyTo } : {}),
      });
      return result?.success === true && result.messageId ? String(result.messageId) : undefined;
    },
    async edit(messageId, text, parseMode) {
      if (platform === 'telegram') {
        try {
          await edit(channelId, messageId, text, parseMode ? { parseMode } : {});
        } catch (error) {
          // Telegram refuses an edit that changes nothing; the text is there.
          if (/message is not modified/i.test(error instanceof Error ? error.message : String(error))) return;
          throw error;
        }
        return;
      }
      if (platform === 'discord') {
        await edit(channelId, messageId, text);
        return;
      }
      // Slack: keep Block Kit coherent with the text, exactly as send() builds it.
      let blocks: unknown[] | undefined;
      if (process.env.CODEBUDDY_SLACK_BLOCK_KIT === 'true' && text.trim()) {
        const { formatResponseAsBlocks } = await import('./slack/block-builder.js');
        blocks = formatResponseAsBlocks(text).slice(0, 50);
      }
      await edit(channelId, messageId, text, blocks);
    },
    async remove(messageId) {
      await remove(channelId, messageId);
    },
    async sendExtra(text) {
      return send({ channelId, content: text });
    },
  };
}

export interface ChannelStreamEditorOptions {
  mode: StreamEditMode;
  minIntervalMs?: number;
}

type EditorState = 'live' | 'broken' | 'settled';

function truncatePreview(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let cut = limit - 1;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // never split a surrogate pair
  return `${text.slice(0, cut)}…`;
}

function toolNames(event: StreamingChunk): string[] {
  const calls = event.toolCalls ?? (event.toolCall ? [event.toolCall] : []);
  return calls
    .map((call) => call?.function?.name)
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
}

/** Second line of defence on a streamed prefix: hide an unterminated thinking block. */
function sanitizePreview(raw: string): string {
  let text = raw;
  const open = text.search(/<think(?:ing)?>/i);
  if (open >= 0 && !/<\/think(?:ing)?>/i.test(text.slice(open))) text = text.slice(0, open);
  return stripInvisibleChars(sanitizeModelOutput(text)).trim();
}

export class ChannelStreamEditor {
  private readonly minIntervalMs: number;
  private readonly limit: number;
  private state: EditorState = 'live';
  private messageId: string | undefined;
  private desired: string | undefined;
  private shown: string | undefined;
  private lastOpAt = Number.NEGATIVE_INFINITY;
  private inFlight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private turnText = '';
  private activeTool: string | undefined;

  constructor(
    private readonly target: ChannelStreamEditTarget,
    private readonly options: ChannelStreamEditorOptions,
  ) {
    const policy = getChannelPolicy(target.platform);
    this.minIntervalMs = Math.max(policy.chunkDelayMs, options.minIntervalMs ?? CHANNEL_STREAM_EDIT_MIN_INTERVAL_MS);
    this.limit = policy.maxChunkSize > 0
      ? Math.min(policy.maxChunkSize, CHANNEL_STREAM_PREVIEW_LIMITS[target.platform])
      : CHANNEL_STREAM_PREVIEW_LIMITS[target.platform];
  }

  /** True once a preview message is visible on the platform. */
  get hasPreview(): boolean {
    return this.messageId !== undefined && this.state !== 'broken';
  }

  /** Engine observer: never throws, never awaits the platform. */
  readonly observe = (event: StreamingChunk): void => {
    if (this.state !== 'live') return;
    try {
      if (event.type === 'content' && typeof event.content === 'string') {
        if (USAGE_FOOTER_CHUNK.test(event.content) || isInternalStreamContent(event.content)) return;
        this.turnText += event.content;
        if (this.turnText.trim()) this.activeTool = undefined;
      } else if (event.type === 'tool_calls' || (event.type === 'tool_stream' && event.toolCall)) {
        const names = toolNames(event);
        if (event.type === 'tool_calls') this.turnText = '';
        if (names.length > 0) this.activeTool = names.join(', ');
      }
      this.request(this.previewText());
    } catch (error) {
      logger.debug('Channel stream preview skipped', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  private indicator(): string {
    return this.activeTool ? `${PROGRESS_TEXT} (outil : ${this.activeTool})` : PROGRESS_TEXT;
  }

  private previewText(): string {
    if (this.options.mode === 'progress') return truncatePreview(this.indicator(), this.limit);
    const text = sanitizePreview(this.turnText);
    if (!text || AGENT_FAILURE_PREFIX.test(text)) return truncatePreview(this.indicator(), this.limit);
    return truncatePreview(text, this.limit);
  }

  private request(text: string): void {
    this.desired = text;
    this.pump();
  }

  private pump(): void {
    if (this.state !== 'live' || this.inFlight || this.timer) return;
    if (this.desired === undefined || this.desired === this.shown) return;
    const wait = this.lastOpAt + this.minIntervalMs - Date.now();
    if (wait > 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.pump();
      }, wait);
      this.timer.unref?.();
      return;
    }
    const text = this.desired;
    this.inFlight = this.apply(text).finally(() => {
      // Spaced from completion: latency can never bring two arrivals closer.
      this.lastOpAt = Date.now();
      this.inFlight = null;
      this.pump();
    });
  }

  private async apply(text: string): Promise<void> {
    try {
      if (this.messageId === undefined) {
        const id = await this.target.sendPreview(text);
        if (!id) {
          this.state = this.state === 'settled' ? 'settled' : 'broken';
          return;
        }
        this.messageId = id;
      } else {
        await this.target.edit(this.messageId, text, 'plain');
      }
      this.shown = text;
    } catch (error) {
      if (this.state === 'live') this.state = 'broken';
      logger.debug('Channel stream preview edit failed; final delivery will fall back', {
        platform: this.target.platform,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async stop(): Promise<void> {
    const wasBroken = this.state === 'broken';
    this.state = 'settled';
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    while (this.inFlight) await this.inFlight;
    if (wasBroken) this.state = 'broken';
  }

  private async removePreview(): Promise<void> {
    const id = this.messageId;
    this.messageId = undefined;
    if (!id) return;
    try {
      await this.target.remove(id);
    } catch (error) {
      logger.debug('Channel stream preview could not be removed', {
        platform: this.target.platform,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Turn the preview into the final reply. Resolves to the delivery result
   * when the preview now carries `content` (plus Discord overflow chunks), or
   * to null when the caller must deliver exactly as today — the preview is
   * then already removed (best effort).
   */
  async commit(content: string, parseMode?: StreamEditParseMode): Promise<DeliveryResult | null> {
    await this.stop();
    const broken = this.state === 'broken';
    this.state = 'settled';
    if (!this.messageId) return null;
    const chunks = this.target.platform === 'discord' ? splitDiscordContent(content) : [content];
    const first = chunks[0] ?? '';
    if (
      broken ||
      !first.trim() ||
      (this.target.platform === 'telegram' && first.length > TELEGRAM_FINAL_LIMIT)
    ) {
      await this.removePreview();
      return null;
    }
    const wait = this.lastOpAt + this.minIntervalMs - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const messageId = this.messageId;
    try {
      await this.target.edit(messageId, first, parseMode);
    } catch (error) {
      logger.debug('Channel stream final edit failed; falling back to a normal send', {
        platform: this.target.platform,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.removePreview();
      return null;
    }
    for (const chunk of chunks.slice(1)) {
      const result = await this.target.sendExtra(chunk);
      if (result?.success !== true) return result ?? { success: false, timestamp: new Date() };
    }
    return { success: true, messageId, timestamp: new Date() };
  }

  /** Abandon the preview (photo/widget delivery, error, timeout). */
  async discard(): Promise<void> {
    await this.stop();
    this.state = 'settled';
    await this.removePreview();
  }
}
