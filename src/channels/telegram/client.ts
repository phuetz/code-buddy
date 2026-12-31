import { renderOutput } from '../../conversation/output-presentation.js';
/**
 * Telegram Channel Client
 *
 * Telegram bot implementation using the Telegram Bot API.
 * Supports both polling and webhook modes.
 */

import { deflateSync } from 'node:zlib';
import { loadTelegramWidgetsConfig, widgetsEnabled } from '../../config/telegram-widgets.js';
import { WidgetApprovals } from './widget-approval.js';
import type { TelegramWidgetOptions, TelegramWidgetQuery } from './types.js';
import { EventEmitter } from 'events';
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { readJsonAtomicSync, writeJsonAtomicSync } from '../../utils/atomic-write.js';
import type {
  TelegramConfig,
  TelegramUpdate,
  TelegramMessage,
  TelegramUser,
  TelegramChat,
  TelegramCallbackQuery,
  TelegramApiResponse,
  TelegramInlineKeyboardMarkup,
} from './types.js';
import type {
  ChannelUser,
  ChannelInfo,
  InboundMessage,
  OutboundMessage,
  DeliveryResult,
  ChannelStatus,
  MessageAttachment,
  ContentType,
  MessageButton,
} from '../core.js';
import {
  BaseChannel,
  getSessionKey,
  checkDMPairing,
  getDMPairing,
  resolveInboundSenderAccess,
  type InboundSenderAccess,
  UNPAIRED_SENDER_REPLY,
} from '../core.js';
import { logger } from '../../utils/logger.js';
import { ProFeatures } from '../pro/pro-features.js';
import type { MessageButton as ProMessageButton } from '../pro/types.js';
import { TelegramProFormatter } from './pro-formatter.js';
import { renderWidgetDataToPng, renderWidgetHtmlToPng } from '../../widgets/widget-image-renderer.js';
import { resolveTelegramApiBase } from '../../utils/telegram-api-base.js';
const TELEGRAM_UPLOAD_LIMIT = 50 * 1024 * 1024;
export const VOICE_TRANSCRIPTION_FAILED = '[transcription vocale échouée]';
const POLL_REQUEST_MARGIN_MS = 5_000;
const POLL_RETRY_INITIAL_MS = 2_000;
const POLL_RETRY_MAX_MS = 60_000;
const NEXT_POLL_DELAY_MS = 100;

/**
 * Telegram channel implementation
 */

/** Default debounce for a Telegram album — every photo lands in ONE reaction. */
export const DEFAULT_TELEGRAM_MEDIA_GROUP_MS = 1_500;

/**
 * How long to wait for the rest of an album before reacting. Telegram delivers
 * an album as independent updates seconds apart on a slow uplink; reacting to
 * the first photo alone is the "she answered before I finished sending" bug.
 * Bounded 50 ms - 10 s; invalid values fall back to the default.
 */
export function telegramMediaGroupWindowMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.CODEBUDDY_TELEGRAM_MEDIA_GROUP_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TELEGRAM_MEDIA_GROUP_MS;
  return Math.min(10_000, Math.max(50, Math.floor(raw)));
}

export class TelegramChannel extends BaseChannel {
  private pollingActive = false;
  private pollingTimeout: NodeJS.Timeout | null = null;
  private pollingWatchdog: NodeJS.Timeout | null = null;
  private activePollController: AbortController | null = null;
  private activePollPromise: Promise<void> | null = null;
  private pollingGeneration = 0;
  private watchdogBaselineAt = 0;
  private lastUpdateId = 0;
  private botInfo: TelegramUser | null = null;
  private consecutiveErrors = 0;
  private readonly mediaGroups = new Map<string, {
    messages: TelegramMessage[];
    timer: NodeJS.Timeout;
  }>();

  // Lazy-loaded pro features bundle
  private _pro?: ProFeatures;
  private _widgetApprovals?: WidgetApprovals;
  private widgetWarning = false;
  private get widgetApprovals(): WidgetApprovals {
    return this._widgetApprovals ??= new WidgetApprovals(this.scopedAuth);
  }

  warnWidgetFallback(): void {
    if (this.widgetWarning) return;
    this.widgetWarning = true;
    logger.warn('Telegram widgets unavailable; using text and buttons');
  }

  constructor(config: TelegramConfig) {
    super('telegram', config);
    if (process.env.CODEBUDDY_INBOUND_AUTONOMY === 'true') {
      const commands = [...(config.commands ?? [])];
      for (const command of ['stop', 'new']) {
        if (!commands.some((item) => item.command.replace(/^\//, '') === command)) {
          commands.push({ command, description: command === 'stop' ? 'Stop current turn' : 'Start a new conversation' });
        }
      }
      const runtimeConfig: TelegramConfig = { ...config, commands };
      this.config = runtimeConfig;
    }
    if (!config.token) {
      throw new Error('Telegram bot token is required');
    }
  }

  private get telegramConfig(): TelegramConfig {
    return this.config as TelegramConfig;
  }

  private get apiUrl(): string {
    return `${resolveTelegramApiBase()}/bot${this.telegramConfig.token}`;
  }

  private offsetFilePath(): string {
    const override = process.env.CODEBUDDY_TELEGRAM_OFFSET_DIR?.trim();
    const root = override
      || process.env.HOME
      || process.env.USERPROFILE
      || homedir();
    return path.join(root, '.codebuddy', `telegram-offset-${this.botId}.json`);
  }

  private loadPersistedOffset(): void {
    const parsed = readJsonAtomicSync<{ lastUpdateId?: unknown } | null>(this.offsetFilePath(), null, {
      mode: 0o600,
      isValid: (value): value is { lastUpdateId?: unknown } => Boolean(
        value && typeof value === 'object' && !Array.isArray(value),
      ),
    });
    const value = Number(parsed?.lastUpdateId);
    if (Number.isFinite(value) && value > 0) {
      this.lastUpdateId = value;
    }
  }

  private persistOffset(): void {
    try {
      const file = this.offsetFilePath();
      writeJsonAtomicSync(file, { lastUpdateId: this.lastUpdateId }, { mode: 0o600 });
    } catch (error) {
      logger.warn('Telegram offset persist failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Stable per-bot id, derived synchronously from the token (the part before
   * the colon in `<botId>:<secret>` IS the bot's numeric id — no need to wait
   * for getMe). Used to isolate sessions per bot when several bots share one
   * process, and to look up per-bot persona config.
   */
  get botId(): string {
    return (this.telegramConfig.token || '').split(':')[0] || 'unknown';
  }

  /** Prefix a session key with this bot's id so two bots never share a chat session. */
  private scopeSessionKey(base: string | undefined): string {
    return `${this.botId}:${base ?? 'global'}`;
  }

  /** Lazy getter for ProFeatures bundle with TelegramProFormatter */
  get pro(): ProFeatures {
    if (!this._pro) {
      this._pro = new ProFeatures({
        adminUsers: this.telegramConfig.adminUsers || [],
        formatter: new TelegramProFormatter(),
        diffFirst: this.telegramConfig.diffFirst,
        ciWatch: this.telegramConfig.ciWatch
          ? { ...this.telegramConfig.ciWatch, mutedPatterns: this.telegramConfig.ciWatch.mutedPatterns || [] }
          : undefined,
        enhancedCommands: this.telegramConfig.enhancedCommands,
        scopedAuth: this.telegramConfig.scopedAuth,
      });
    }
    return this._pro!;
  }

  // Convenience accessors for backward compatibility
  get scopedAuth() { return this.pro.scopedAuth; }
  get diffFirst() { return this.pro.diffFirst; }
  get runTracker() { return this.pro.runTracker; }
  get runCommands() { return this.pro.runCommands; }
  get enhancedCommands() { return this.pro.enhancedCommands; }
  get ciWatcher() { return this.pro.ciWatcher; }

  /**
   * Make API request to Telegram
   */
  private async apiRequest<T>(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.apiUrl}/${method}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: params ? JSON.stringify(params) : undefined,
      ...(signal ? { signal } : {}),
    });

    const data = (await response.json()) as TelegramApiResponse<T>;

    if (!data.ok) {
      throw new Error(
        `Telegram API error: ${data.description || 'Unknown error'} (${data.error_code})`
      );
    }

    return data.result as T;
  }

  private widgetState(data: Record<string, string | undefined>): void {
    if (!widgetsEnabled()) throw new Error('Telegram widgets disabled');
    const config = loadTelegramWidgetsConfig();
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined && Buffer.byteLength(value, 'utf8') > config.stateBytes) {
        throw new Error(`Telegram widget ${key} exceeds ${config.stateBytes} bytes`);
      }
    }
  }

  async sendWidget(chatId: string, options: TelegramWidgetOptions): Promise<TelegramMessage> {
    this.widgetState({ chat_data: options.chat_data, public_data: options.public_data });
    const config = loadTelegramWidgetsConfig();
    const size = Buffer.byteLength(options.html, 'utf8');
    if (!size || size > config.htmlBytes) throw new Error(`Telegram widget HTML exceeds ${config.htmlBytes} bytes`);
    if (deflateSync(options.html, { level: 9 }).length > config.compressedBytes) {
      throw new Error(`Telegram widget zlib9 exceeds ${config.compressedBytes} bytes`);
    }
    return this.apiRequest('sendWidget', { chat_id: chatId, ...options }, AbortSignal.timeout(config.requestTimeoutMs));
  }

  async editMessageWidgetData(chatId: string, messageId: number, data: { chat_data?: string; public_data?: string }): Promise<boolean> {
    this.widgetState(data);
    return this.apiRequest('editMessageWidgetData', { chat_id: chatId, message_id: messageId, ...data }, AbortSignal.timeout(loadTelegramWidgetsConfig().requestTimeoutMs));
  }

  async answerWidgetQuery(queryId: string, data?: string): Promise<boolean> {
    this.widgetState({ data });
    return this.apiRequest('answerWidgetQuery', { widget_query_id: queryId, ...(data === undefined ? {} : { data }) }, AbortSignal.timeout(loadTelegramWidgetsConfig().requestTimeoutMs));
  }

  async sendWidgetApproval(chatId: string, userId: string, expiresAt: number,
    decide: (approved: boolean) => Promise<boolean>, view?: () => Promise<void>, operation?: import('./widget-approval.js').WidgetOperation): Promise<boolean> {
    if (!widgetsEnabled() || !/^[1-9]\d*$/.test(chatId) || chatId !== userId) return false;
    let id: string | undefined;
    try {
      const config = loadTelegramWidgetsConfig();
      id = this.widgetApprovals.create(chatId, userId, expiresAt, decide, view, operation);
      const result = await this.sendWidget(chatId, {
        html: config.approvalHtml, chat_data: JSON.stringify(this.widgetApprovals.state(id, userId, chatId)),
        allow_queries: true, caption: 'Confirmation Code Buddy — les boutons ci-dessous fonctionnent aussi sans widgets.',
        reply_markup: { inline_keyboard: [[
          { text: 'Approuver', callback_data: `w:${id}:approve` },
          { text: 'Refuser', callback_data: `w:${id}:deny` },
          ...(view ? [{ text: 'Voir le diff', callback_data: `w:${id}:diff` }] : []),
          ...(operation ? [{ text: 'Voir l’opération', callback_data: `w:${id}:details` }] : []),
        ]] },
      });
      this.widgetApprovals.bind(id, result.message_id);
      return true;
    } catch {
      if (id) this.widgetApprovals.remove(id);
      this.warnWidgetFallback();
      return false;
    }
  }

  private async handleWidgetQuery(query: TelegramWidgetQuery): Promise<void> {
    let answer = 'Requête refusée';
    let answered = false;
    if (query.type.type === 'data' && !query.from.is_bot && query.chat?.type === 'private' && query.message_id !== undefined &&
        Buffer.byteLength(query.data, 'utf8') <= loadTelegramWidgetsConfig().queryBytes) {
      answer = await this.widgetApprovals.handle(query.data, String(query.from.id), String(query.chat.id), query.message_id, query.id, async () => {
        await this.answerWidgetQuery(query.id, 'Requête acceptée');
        answered = true;
      });
    }
    if (!answered) await this.answerWidgetQuery(query.id, answer);
    if (!query.from.is_bot && query.chat?.type === 'private' && query.message_id !== undefined) {
      await this.refreshWidgetApproval(query.data, String(query.from.id), String(query.chat.id), query.message_id, answer);
    }
  }

  private widgetRefreshes = new Map<string, Promise<void>>();
  private async refreshWidgetApproval(data: string, user: string, chat: string, message: number, answer: string): Promise<void> {
    const id = data.split(':')[0]!;
    const previous = this.widgetRefreshes.get(id) || Promise.resolve();
    const refresh = previous.catch(() => {}).then(async () => {
      // Private operation details must never be copied into shared widget data.
      const notice = data.split(':')[1] === 'details' ? undefined : answer;
      const state = this.widgetApprovals.state(id, user, chat, message, notice);
      if (state) await this.editMessageWidgetData(chat, message, { chat_data: JSON.stringify(state) });
    });
    this.widgetRefreshes.set(id, refresh);
    try { await refresh; } finally { if (this.widgetRefreshes.get(id) === refresh) this.widgetRefreshes.delete(id); }
  }

  private async apiMultipartRequest<T>(
    method: string,
    params: Record<string, unknown>,
    fileParam: string,
    attachment: MessageAttachment
  ): Promise<T> {
    let bytes: Buffer;
    if (attachment.filePath) {
      const fs = await import('node:fs/promises');
      bytes = await fs.readFile(attachment.filePath);
      if (bytes.byteLength === 0 || bytes.byteLength > TELEGRAM_UPLOAD_LIMIT) {
        throw new Error('Telegram attachment must be between 1 byte and 50 MiB');
      }
    } else {
      const maximumBase64Length = Math.ceil(TELEGRAM_UPLOAD_LIMIT / 3) * 4 + 4;
      if (
        !attachment.data ||
        attachment.data.length > maximumBase64Length ||
        !/^[A-Za-z0-9+/]*={0,2}$/u.test(attachment.data)
      ) {
        throw new Error('Telegram attachment data must be valid base64');
      }
      bytes = Buffer.from(attachment.data, 'base64');
      if (bytes.byteLength === 0 || bytes.byteLength > TELEGRAM_UPLOAD_LIMIT) {
        throw new Error('Telegram attachment must be between 1 byte and 50 MiB');
      }
    }
    const form = new FormData();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      form.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
    const fallbackExtension = attachment.type === 'video' ? 'mp4' : 'bin';
    const requestedName = attachment.fileName?.replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 128);
    const fileName = requestedName || `attachment.${fallbackExtension}`;
    // Copy into a plain ArrayBuffer: Node's Buffer may be backed by a
    // SharedArrayBuffer, which is not a valid DOM BlobPart in strict TS types.
    const blobBuffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(blobBuffer).set(bytes);
    form.append(
      fileParam,
      new Blob([blobBuffer], { type: attachment.mimeType || 'application/octet-stream' }),
      fileName
    );

    const response = await fetch(`${this.apiUrl}/${method}`, { method: 'POST', body: form });
    const data = (await response.json()) as TelegramApiResponse<T>;
    if (!data.ok) {
      throw new Error(
        `Telegram API error: ${data.description || 'Unknown error'} (${data.error_code})`
      );
    }
    return data.result as T;
  }

  /**
   * Connect to Telegram
   */
  async connect(): Promise<void> {
    try {
      // Get bot info
      this.botInfo = await this.apiRequest<TelegramUser>('getMe');

      this.status.connected = true;
      this.status.authenticated = true;
      this.status.info = {
        botId: this.botInfo.id,
        botUsername: this.botInfo.username,
        botName: this.botInfo.first_name,
      };

      // Register commands if provided
      if (this.telegramConfig.commands && this.telegramConfig.commands.length > 0) {
        await this.setCommands();
      }

      // Register enhanced commands if enabled
      if (this.telegramConfig.enhancedCommands !== false) {
        try {
          const cmds = this.pro.formatter.getCommandList();
          await this.apiRequest('setMyCommands', {
            commands: cmds.map((c) => ({
              command: c.command.replace(/^\//, ''),
              description: c.description,
            })),
          });
        } catch {
          // Non-fatal - commands still work without registration
        }
      }

      // Start CI watcher if configured
      if (this.telegramConfig.ciWatch?.enabled) {
        this.pro.ciWatcher.start();
      }

      // Start polling or set webhook
      if (this.telegramConfig.webhookUrl) {
        await this.setWebhook();
      } else {
        await this.startPolling();
      }

      this.emit('connected', 'telegram');
    } catch (error) {
      this.status.error = error instanceof Error ? error.message : String(error);
      this.emit('error', 'telegram', error);
      throw error;
    }
  }

  /**
   * Disconnect from Telegram
   */
  async disconnect(): Promise<void> {
    this.pollingActive = false;
    this.pollingGeneration++;
    this.consecutiveErrors = 0;
    this.activePollController?.abort(new Error('Telegram polling stopped'));
    this.activePollController = null;
    if (this.activePollPromise) {
      await this.activePollPromise.catch(() => {});
      this.activePollPromise = null;
    }

    // Clean up pro features
    if (this._pro) this._pro.destroy();
    if (this.pollingTimeout) {
      clearTimeout(this.pollingTimeout);
      this.pollingTimeout = null;
    }
    if (this.pollingWatchdog) {
      clearTimeout(this.pollingWatchdog);
      this.pollingWatchdog = null;
    }
    for (const batch of this.mediaGroups.values()) clearTimeout(batch.timer);
    this.mediaGroups.clear();

    // Delete webhook if set
    if (this.telegramConfig.webhookUrl) {
      try {
        await this.apiRequest('deleteWebhook');
      } catch {
        // Ignore errors during disconnect
      }
    }

    this.status.connected = false;
    this.emit('disconnected', 'telegram');
  }

  /**
   * Send a message
   */
  async send(message: OutboundMessage): Promise<DeliveryResult> {
    try {
      const params: Record<string, unknown> = {
        chat_id: message.channelId,
        text: message.content,
        parse_mode: this.getParseMode(message.parseMode),
        disable_notification: message.silent ?? this.telegramConfig.disableNotification,
        disable_web_page_preview: message.disablePreview,
      };

      const widget = message.channelData?.telegram;
      if (widget?.widgetHtml || widget?.data !== undefined) {
        let png: Buffer | null = null;
        try {
          png = widget.widgetHtml
            ? await renderWidgetHtmlToPng(widget.widgetHtml)
            : await renderWidgetDataToPng(widget.data);
        } catch (error) {
          logger.warn('[telegram] widget PNG render failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (png) {
          return this.sendWithAttachments({
            ...message,
            content: message.content.slice(0, 1024),
            attachments: [{
              type: 'image',
              data: png.toString('base64'),
              fileName: 'code-buddy-widget.png',
              mimeType: 'image/png',
            }],
          });
        }
        // Do not claim that a card was delivered when Chromium failed. The
        // text remains useful and explicitly tells the recipient what happened.
        params.text = `${message.content}\n\n[Carte visuelle indisponible : réponse texte envoyée.]`;
        params.parse_mode = undefined;
      }

      // Add reply
      if (message.replyTo) {
        params.reply_to_message_id = parseInt(message.replyTo, 10);
      }

      // Add thread
      if (message.threadId) {
        params.message_thread_id = parseInt(message.threadId, 10);
      }

      // Add buttons
      if (message.buttons && message.buttons.length > 0) {
        params.reply_markup = this.buildKeyboard(message.buttons);
      }

      // Handle attachments
      if (message.attachments && message.attachments.length > 0) {
        return this.sendWithAttachments(message);
      }

      const result = await this.apiRequest<TelegramMessage>('sendMessage', params);

      return {
        success: true,
        messageId: String(result.message_id),
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date(),
      };
    }
  }

  /**
   * Send message with attachments
   */
  private async sendWithAttachments(message: OutboundMessage): Promise<DeliveryResult> {
    const attachment = message.attachments?.[0];
    if (!attachment) {
      return {
        success: false,
        error: 'No attachment to send',
        timestamp: new Date(),
      };
    }
    const params: Record<string, unknown> = {
      chat_id: message.channelId,
      caption: message.content,
      parse_mode: this.getParseMode(message.parseMode),
      disable_notification: message.silent ?? this.telegramConfig.disableNotification,
    };
    if (message.replyTo) params.reply_to_message_id = parseInt(message.replyTo, 10);
    if (message.threadId) params.message_thread_id = parseInt(message.threadId, 10);

    let method: string;
    let fileParam: string;

    switch (attachment.type) {
      case 'image':
        method = 'sendPhoto';
        fileParam = 'photo';
        break;
      case 'audio':
        method = 'sendAudio';
        fileParam = 'audio';
        break;
      case 'video':
        method = 'sendVideo';
        fileParam = 'video';
        break;
      case 'voice':
        method = 'sendVoice';
        fileParam = 'voice';
        break;
      case 'file':
      default:
        method = 'sendDocument';
        fileParam = 'document';
        break;
    }

    // Use URL, local path, base64 data, or file_id
    if (attachment.url) {
      params[fileParam] = attachment.url;
    } else if (attachment.filePath || attachment.data) {
      try {
        const result = await this.apiMultipartRequest<TelegramMessage>(
          method,
          params,
          fileParam,
          attachment
        );
        return {
          success: true,
          messageId: String(result.message_id),
          timestamp: new Date(),
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
          timestamp: new Date(),
        };
      }
    }

    try {
      const result = await this.apiRequest<TelegramMessage>(method, params);
      return {
        success: true,
        messageId: String(result.message_id),
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date(),
      };
    }
  }

  /**
   * Set webhook
   */
  private async setWebhook(): Promise<void> {
    const params: Record<string, unknown> = {
      url: this.telegramConfig.webhookUrl,
      allowed_updates: ['message', 'edited_message', 'callback_query', ...(widgetsEnabled() ? ['widget_query'] : [])],
    };

    if (this.telegramConfig.webhookSecret) {
      params.secret_token = this.telegramConfig.webhookSecret;
    }

    await this.apiRequest('setWebhook', params);
  }

  /**
   * Set bot commands
   */
  private async setCommands(): Promise<void> {
    const commands = this.telegramConfig.commands!.map((cmd) => ({
      command: cmd.command.replace(/^\//, ''),
      description: cmd.description,
    }));

    await this.apiRequest('setMyCommands', { commands });
  }

  /**
   * Return the bot command names registered with this adapter.
   *
   * Implements {@link SlashCommandProvider} so the slash-parity checker can
   * report real parity instead of falling back to an empty list. Names come
   * from the configured `commands` (the same set pushed to Telegram via
   * {@link setCommands}), normalized without a leading slash.
   */
  getRegisteredCommands(): string[] {
    const commands = this.telegramConfig.commands ?? [];
    return commands.map((cmd) => cmd.command.replace(/^\//, ''));
  }

  /**
   * Start polling for updates
   */
  private async startPolling(): Promise<void> {
    // Delete any existing webhook
    await this.apiRequest('deleteWebhook');
    this.loadPersistedOffset();

    this.pollingActive = true;
    this.consecutiveErrors = 0;
    this.watchdogBaselineAt = Date.now();
    const generation = ++this.pollingGeneration;
    this.armPollingWatchdog(generation);
    this.launchPoll(generation);
  }

  /**
   * Poll for updates. Every failure schedules the next attempt; no detached
   * promise is allowed to terminate the only polling loop.
   */
  private async poll(generation: number): Promise<void> {
    if (!this.isCurrentPoll(generation)) return;

    try {
      const updates = await this.requestPollingUpdates();
      if (!this.isCurrentPoll(generation)) return;

      this.consecutiveErrors = 0;
      this.status.connected = true;
      this.status.error = undefined;
      this.status.lastSuccessfulPoll = new Date();
      this.watchdogBaselineAt = Date.now();
      this.armPollingWatchdog(generation);

      for (const update of updates) {
        this.lastUpdateId = update.update_id;
        await this.handleUpdate(update);
        this.persistOffset();
      }
    } catch (error) {
      if (!this.isCurrentPoll(generation)) return;
      this.handlePollingFailure(error, generation);
      return;
    }

    if (this.isCurrentPoll(generation)) {
      this.schedulePoll(NEXT_POLL_DELAY_MS, generation);
    }
  }

  private get longPollTimeoutSeconds(): number {
    const configured = this.telegramConfig.pollingTimeout ?? 30;
    return Number.isFinite(configured) && configured > 0 ? configured : 30;
  }

  private async requestPollingUpdates(): Promise<TelegramUpdate[]> {
    const timeoutMs = this.longPollTimeoutSeconds * 1_000 + POLL_REQUEST_MARGIN_MS;
    const controller = new AbortController();
    this.activePollController = controller;
    const timeoutError = new Error(`Telegram getUpdates timed out after ${timeoutMs}ms`);

    let rejectOnAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = () => {
        const reason = controller.signal.reason;
        reject(reason instanceof Error ? reason : new Error('Telegram getUpdates aborted'));
      };
      controller.signal.addEventListener('abort', rejectOnAbort, { once: true });
    });
    const hardTimeout = setTimeout(() => controller.abort(timeoutError), timeoutMs);

    try {
      return await Promise.race([
        this.apiRequest<TelegramUpdate[]>('getUpdates', {
          offset: this.lastUpdateId + 1,
          timeout: this.longPollTimeoutSeconds,
          allowed_updates: ['message', 'edited_message', 'callback_query', ...(widgetsEnabled() ? ['widget_query'] : [])],
        }, controller.signal),
        aborted,
      ]);
    } finally {
      clearTimeout(hardTimeout);
      if (rejectOnAbort) controller.signal.removeEventListener('abort', rejectOnAbort);
      if (this.activePollController === controller) this.activePollController = null;
    }
  }

  private launchPoll(generation: number): void {
    this.activePollPromise = this.poll(generation).catch((error) => {
      if (!this.isCurrentPoll(generation)) return;
      this.handlePollingFailure(error, generation);
    }).finally(() => {
      if (this.isCurrentPoll(generation)) {
        this.activePollPromise = null;
      }
    });
  }

  private schedulePoll(delayMs: number, generation: number): void {
    if (!this.isCurrentPoll(generation)) return;
    if (this.pollingTimeout) clearTimeout(this.pollingTimeout);
    this.pollingTimeout = setTimeout(() => {
      this.pollingTimeout = null;
      this.launchPoll(generation);
    }, delayMs);
  }

  private handlePollingFailure(error: unknown, generation: number): void {
    this.consecutiveErrors++;
    const retryInMs = this.getPollingRetryDelay();
    const message = error instanceof Error ? error.message : String(error);
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : undefined;

    this.status.connected = false;
    this.status.error = `Telegram getUpdates failed: ${message}`;
    logger.warn('Telegram getUpdates failed; retrying polling', {
      error: message,
      ...(code ? { code } : {}),
      consecutiveErrors: this.consecutiveErrors,
      retryInMs,
    });

    // Schedule before notifying listeners: a faulty error listener must not be
    // able to kill the polling loop it is supposed to observe.
    this.schedulePoll(retryInMs, generation);
    if (this.listenerCount('error') > 0) {
      try {
        this.emit('error', 'telegram', error);
      } catch (listenerError) {
        logger.error('Telegram polling error listener failed', {
          error: listenerError instanceof Error ? listenerError.message : String(listenerError),
        });
      }
    }
  }

  private getPollingRetryDelay(): number {
    return Math.min(
      POLL_RETRY_INITIAL_MS * 2 ** Math.max(0, this.consecutiveErrors - 1),
      POLL_RETRY_MAX_MS,
    );
  }

  private armPollingWatchdog(generation: number): void {
    if (this.pollingWatchdog) clearTimeout(this.pollingWatchdog);
    const staleAfterMs = this.longPollTimeoutSeconds * 3_000;
    this.pollingWatchdog = setTimeout(() => {
      this.pollingWatchdog = null;
      if (!this.isCurrentPoll(generation)) return;

      const staleForMs = Date.now() - this.watchdogBaselineAt;
      if (staleForMs < staleAfterMs) {
        this.armPollingWatchdog(generation);
        return;
      }

      const lastSuccessfulPoll = this.status.lastSuccessfulPoll?.toISOString() ?? null;
      const errorMessage = `Telegram polling watchdog: no successful getUpdates for ${staleForMs}ms`;
      this.status.connected = false;
      this.status.error = errorMessage;
      this.consecutiveErrors++;
      const retryInMs = this.getPollingRetryDelay();
      logger.error('Telegram polling watchdog detected a stale poll loop; restarting', {
        staleForMs,
        staleAfterMs,
        lastSuccessfulPoll,
        retryInMs,
      });

      const nextGeneration = ++this.pollingGeneration;
      this.activePollController?.abort(new Error(errorMessage));
      this.activePollController = null;
      if (this.pollingTimeout) {
        clearTimeout(this.pollingTimeout);
        this.pollingTimeout = null;
      }
      this.watchdogBaselineAt = Date.now();
      this.armPollingWatchdog(nextGeneration);
      this.schedulePoll(retryInMs, nextGeneration);
    }, staleAfterMs);
  }

  private isCurrentPoll(generation: number): boolean {
    return this.pollingActive && generation === this.pollingGeneration;
  }

  /**
   * Handle webhook update
   */
  async handleWebhook(update: TelegramUpdate, secret?: string): Promise<boolean> {
    // Validate secret if configured
    if (this.telegramConfig.webhookSecret && secret !== this.telegramConfig.webhookSecret) {
      return false;
    }

    await this.handleUpdate(update);
    return true;
  }

  /**
   * Handle an update
   */
  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    // Guard the whole dispatch: a throw here used to be swallowed by the poll
    // loop's catch, silently dropping the message with no trace.
    try {
      if (widgetsEnabled() && update.widget_query) {
        await this.handleWidgetQuery(update.widget_query);
      } else if (update.message) {
        await this.handleMessage(update.message);
      } else if (update.edited_message) {
        // Could emit 'message-edited' event
        await this.handleMessage(update.edited_message);
      } else if (update.callback_query) {
        await this.handleCallbackQuery(update.callback_query);
      }
    } catch (e) {
      logger.error('Telegram update handler error', {
        err: e instanceof Error ? (e.stack || e.message) : String(e),
      });
    }
  }

  /**
   * Handle incoming message
   */
  private inboundIdentities(msg: TelegramMessage): string[] {
    const userId = msg.from?.id?.toString() ?? '';
    const username = msg.from?.username;
    return [userId, ...(username ? [username, `@${username}`] : [])];
  }

  private async inboundAccess(msg: TelegramMessage): Promise<InboundSenderAccess> {
    return resolveInboundSenderAccess({
      allowedUsers: this.config.allowedUsers,
      identities: this.inboundIdentities(msg),
      pairingRequired: getDMPairing().requiresPairing('telegram'),
      pairingApproved: await this.isPairedSender('telegram', msg.from?.id?.toString()),
      isDirect: msg.chat.type === 'private',
    });
  }

  private async refuseUnpairedSender(chatId: string): Promise<void> {
    try {
      await this.send({ channelId: chatId, content: UNPAIRED_SENDER_REPLY });
    } catch {
      /* refuse must not throw */
    }
  }

  private async handleMessage(msg: TelegramMessage): Promise<void> {
    const chatId = msg.chat.id.toString();
    if (!this.isChannelAllowed(chatId)) {
      return;
    }

    const access = await this.inboundAccess(msg);
    if (access === 'ignore') return;
    if (access === 'refuse') {
      await this.refuseUnpairedSender(chatId);
      return;
    }

    // Telegram delivers an album as several independent updates and usually
    // keeps the caption only on the first one. Debounce the shared media group
    // so downstream perception receives every photo in ONE multimodal turn.
    if (msg.media_group_id) {
      this.queueMediaGroup(msg);
      return;
    }

    await this.processAllowedMessages([msg], { skipPairing: access === 'allow' });
  }

  private queueMediaGroup(msg: TelegramMessage): void {
    const groupId = `${this.botId}:${msg.chat.id}:${msg.media_group_id!}`;
    const current = this.mediaGroups.get(groupId);
    if (current) clearTimeout(current.timer);
    const messages = current?.messages ?? [];
    messages.push(msg);
    const timer = setTimeout(() => {
      this.mediaGroups.delete(groupId);
      void this.processAllowedMessages(messages).catch((error) => {
        logger.error('Telegram media group handler error', {
          mediaCount: messages.length,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, telegramMediaGroupWindowMs());
    timer.unref?.();
    this.mediaGroups.set(groupId, { messages, timer });
  }

  private async processAllowedMessages(
    messages: TelegramMessage[],
    gate: { skipPairing?: boolean } = {},
  ): Promise<void> {
    const representative = messages.find((item) => item.text?.trim() || item.caption?.trim()) ?? messages[0];
    if (!representative) return;
    const userId = representative.from?.id?.toString() ?? '';
    const chatId = representative.chat.id.toString();
    const access = gate.skipPairing ? 'allow' : await this.inboundAccess(representative);
    if (access === 'ignore') return;
    if (access === 'refuse') {
      await this.refuseUnpairedSender(chatId);
      return;
    }

    const message = this.convertMessage(representative);
    if (messages.length > 1) {
      message.attachments = messages.flatMap((item) => this.extractAttachments(item));
      message.contentType = message.attachments.some((attachment) => attachment.type === 'image')
        ? 'image'
        : message.contentType;
      message.raw = messages;
      if (!message.content.trim()) message.content = `Analyse ces ${message.attachments.length} photos.`;
    }
    const gated = this.parseCommand(message);
    gated.sessionKey = this.scopeSessionKey(getSessionKey(gated));

    // DM pairing check: gate unapproved DM senders before any user-visible side effect.
    // Static allowlist members skip pairing (they are already trusted).
    if (access !== 'allow') {
      const pairingStatus = await checkDMPairing(gated, this.getAllowedUsers());
      if (!pairingStatus.approved) {
        const pairingMessage = getDMPairing().getPairingMessage(pairingStatus);
        if (pairingMessage) {
          await this.send({
            channelId: chatId,
            content: pairingMessage,
          });
        } else if (!pairingStatus.silent) {
          await this.refuseUnpairedSender(chatId);
        }
        return;
      }
    }

    // Scoped auth check (non-admin users need at least read-only)
    if (this.telegramConfig.scopedAuth) {
      const decision = this.scopedAuth.checkScope(userId, 'read-only');
      if (!decision.allowed) {
        await this.send({
          channelId: chatId,
          content: `Access denied: ${decision.reason || 'No permissions configured'}`,
        });
        return;
      }
    }

    // Voice note → text only after pairing/auth, so a failed transcription never
    // notifies an unapproved sender.
    await this.maybeTranscribeVoice(message);
    if (message.content === VOICE_TRANSCRIPTION_FAILED) {
      return;
    }
    const parsed = this.parseCommand(message);
    parsed.sessionKey = this.scopeSessionKey(getSessionKey(parsed));

    // Apply group policy before enhanced commands, which may never emit an
    // inbound event. ChannelManager reuses this decision for the same object.
    if (!this.acceptsInboundMessage(parsed)) return;

    // Route enhanced commands — but let `council`/`conseil` fall through to the
    // normal message path so the channel AI handler can convene the multi-LLM
    // council (the pro command router doesn't own these).
    // stop/new always reach the AI handler; with CODEBUDDY_INBOUND_AUTONOMY the
    // handler applies its owner-only inbound controls to them.
    const passthroughCommands = new Set(['council', 'conseil', 'new', 'stop', 'goal', 'approve', 'deny']);
    if (
      parsed.isCommand &&
      this.telegramConfig.enhancedCommands !== false &&
      !passthroughCommands.has((parsed.commandName ?? '').toLowerCase())
    ) {
      const handled = await this.routeEnhancedCommand(parsed, chatId, userId);
      if (handled) return;
    }

    this.emit('message', parsed);

    if (parsed.isCommand) {
      this.emit('command', parsed);
    }
  }

  /**
   * Handle callback query (button press)
   */
  private async handleCallbackQuery(query: TelegramCallbackQuery): Promise<void> {
    // Answer the callback to remove loading state
    try {
      await this.apiRequest('answerCallbackQuery', {
        callback_query_id: query.id,
      });
    } catch {
      // Ignore errors
    }

    if (widgetsEnabled() && query.data?.startsWith('w:') && query.message) {
      const answer = query.from.is_bot || query.message.chat.type !== 'private' ? 'Requête refusée' :
        await this.widgetApprovals.handle(query.data.slice(2), String(query.from.id), String(query.message.chat.id), query.message.message_id, query.id);
      if (!query.from.is_bot && query.message.chat.type === 'private') await this.refreshWidgetApproval(query.data.slice(2), String(query.from.id), String(query.message.chat.id), query.message.message_id, answer);
      await this.send({ channelId: String(query.message.chat.id), content: answer });
      return;
    }
    if (query.data && query.message) {
      const userId = query.from.id.toString();
      const chatId = query.message.chat.id.toString();

      const message: InboundMessage = {
        id: query.id,
        channel: this.convertChat(query.message.chat),
        sender: this.convertUser(query.from),
        content: query.data,
        contentType: 'command',
        timestamp: new Date(),
        isCommand: true,
        commandName: 'callback',
        commandArgs: [query.data],
        raw: query,
      };

      // A button follows the same sender rules as a text message.
      const username = query.from.username;
      const access = await this.checkInteractionAccess(message, [userId, username, username ? `@${username}` : undefined]);
      if (!access.allowed) {
        if (access.reply) await this.send({ channelId: chatId, content: access.reply });
        return;
      }
      if (this.telegramConfig.scopedAuth && !access.approvalOwner
        && !this.scopedAuth.checkScope(userId, 'read-only').allowed) return;
      if (!this.acceptsInboundMessage(message)) return;

      // Route pro feature callbacks
      const handled = await this.routeProCallback(query.data, userId, chatId);
      if (handled) return;

      // Attach session key for session isolation
      message.sessionKey = this.scopeSessionKey(getSessionKey(message));

      // Emit as a command-like message (default behavior)
      if (/^\/(approve|deny|new|stop|goal)(?:@\S+)?(?:\s|$)/i.test(message.content)) this.emit('message', message);
      this.emit('command', message);
    }
  }

  /**
   * Route enhanced slash commands via ProFeatures
   */
  private async routeEnhancedCommand(
    parsed: InboundMessage,
    chatId: string,
    userId: string
  ): Promise<boolean> {
    const cmd = parsed.commandName;
    const args = parsed.commandArgs || [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const channel = this;

    const sendFn = async (cId: string, text: string, buttons?: ProMessageButton[]) => {
      await channel.send({
        channelId: cId,
        content: text,
        buttons: buttons?.map((b) => ({
          text: b.text,
          type: b.type,
          url: b.url,
          data: b.data,
        })),
      });
    };

    const handled = await this.pro.routeCommand(cmd || '', args, chatId, userId, sendFn);

    // For /task, also emit the agent_task command event
    if (handled && cmd === 'task' && args.length > 0) {
      const desc = args.join(' ');
      this.emit('command', { ...parsed, commandName: 'agent_task', commandArgs: [desc] });
    }

    return handled;
  }

  /**
   * Route pro feature callback queries via ProFeatures
   */
  private async routeProCallback(
    data: string,
    userId: string,
    chatId: string
  ): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const channel = this;

    const sendFn = async (cId: string, text: string, buttons?: ProMessageButton[]) => {
      await channel.send({
        channelId: cId,
        content: text,
        buttons: buttons?.map((b) => ({
          text: b.text,
          type: b.type,
          url: b.url,
          data: b.data,
        })),
      });
    };

    const emitTask = (cId: string, uId: string, objective: string) => {
      channel.emit('command', {
        id: `pro_${Date.now()}`,
        channel: { id: cId, type: 'telegram' as const },
        sender: { id: uId },
        content: objective,
        contentType: 'text' as ContentType,
        timestamp: new Date(),
        commandName: 'agent_task',
        commandArgs: [objective],
      });
    };

    return this.pro.routeCallback(data, userId, chatId, sendFn, emitTask);
  }

  /**
   * Send a diff preview message
   */
  async sendDiffPreview(
    chatId: string,
    userId: string,
    turnId: number,
    diffs: Array<{ path: string; action: 'create' | 'modify' | 'delete' | 'rename'; linesAdded: number; linesRemoved: number; excerpt: string }>,
    plan?: string,
    fullDiff?: string
  ): Promise<void> {
    const pending = this.pro.diffFirst.createPendingDiff(chatId, userId, turnId, diffs, plan, fullDiff);
    if (widgetsEnabled() && await this.sendWidgetApproval(chatId, userId, pending.expiresAt,
      async (approved) => approved
        ? (await this.diffFirst.handleApply(pending.id, userId)).success
        : (await this.diffFirst.handleCancel(pending.id, userId)).success,
      async () => { await this.send({ channelId: chatId, content: this.diffFirst.handleViewFull(pending.id) || 'Diff indisponible' }); },
    )) return;
    const formatted = this.pro.formatter.formatDiffMessage(pending);

    await this.send({
      channelId: chatId,
      content: formatted.text,
      buttons: formatted.buttons?.map((b) => ({
        text: b.text,
        type: b.type,
        url: b.url,
        data: b.data,
      })),
    });
  }

  /**
   * A reply to one of this bot's own messages addresses the bot without an
   * `@username`. In a forum topic, Telegram sets `reply_to_message` to the
   * topic's creation message on every post: that implicit link is not a reply.
   */
  protected override isNativelyAddressed(message: InboundMessage): boolean {
    const botId = this.botInfo?.id;
    const raw = message.raw as TelegramMessage | undefined;
    const replied = raw?.reply_to_message;
    if (botId === undefined || !replied) return false;
    if (raw.is_topic_message && replied.message_id === raw.message_thread_id) return false;
    return replied.from?.id === botId;
  }

  /**
   * Convert Telegram message to InboundMessage
   */
  private convertMessage(msg: TelegramMessage): InboundMessage {
    const content = msg.text || msg.caption || (msg.photo ? 'Analyse cette photo.' : '');
    const attachments = this.extractAttachments(msg);

    return {
      id: String(msg.message_id),
      channel: this.convertChat(msg.chat),
      sender: this.convertUser(msg.from),
      content,
      contentType: this.determineContentType(msg),
      attachments: attachments.length > 0 ? attachments : undefined,
      replyTo: msg.reply_to_message
        ? String(msg.reply_to_message.message_id)
        : undefined,
      timestamp: new Date(msg.date * 1000),
      threadId: msg.message_thread_id ? String(msg.message_thread_id) : undefined,
      raw: msg,
    };
  }

  /**
   * Convert Telegram chat to ChannelInfo
   */
  private convertChat(chat: TelegramChat): ChannelInfo {
    return {
      id: String(chat.id),
      type: 'telegram',
      botId: this.botId, // which bot received this — for per-bot routing/persona
      name: chat.title || chat.username || chat.first_name,
      isDM: chat.type === 'private',
      isGroup: chat.type === 'group' || chat.type === 'supergroup',
      description: chat.description,
      raw: chat,
    };
  }

  /**
   * Convert Telegram user to ChannelUser
   */
  private convertUser(user?: TelegramUser): ChannelUser {
    if (!user) {
      return { id: 'unknown' };
    }

    const displayName = [user.first_name, user.last_name]
      .filter(Boolean)
      .join(' ');

    return {
      id: String(user.id),
      username: user.username,
      displayName: displayName || user.username || String(user.id),
      isBot: user.is_bot,
      raw: user,
    };
  }

  /**
   * Extract attachments from message
   */
  private extractAttachments(msg: TelegramMessage): MessageAttachment[] {
    const attachments: MessageAttachment[] = [];

    if (msg.photo && msg.photo.length > 0) {
      // Get largest photo
      const photo = msg.photo[msg.photo.length - 1];
      if (photo) {
        attachments.push({
          type: 'image',
          url: photo.file_id, // Will need to call getFile to get actual URL
          width: photo.width,
          height: photo.height,
          size: photo.file_size,
        });
      }
    }

    if (msg.audio) {
      attachments.push({
        type: 'audio',
        url: msg.audio.file_id,
        duration: msg.audio.duration,
        fileName: msg.audio.file_name,
        mimeType: msg.audio.mime_type,
        size: msg.audio.file_size,
      });
    }

    if (msg.video) {
      attachments.push({
        type: 'video',
        url: msg.video.file_id,
        width: msg.video.width,
        height: msg.video.height,
        duration: msg.video.duration,
        fileName: msg.video.file_name,
        mimeType: msg.video.mime_type,
        size: msg.video.file_size,
      });
    }

    if (msg.voice) {
      attachments.push({
        type: 'voice',
        url: msg.voice.file_id,
        duration: msg.voice.duration,
        mimeType: msg.voice.mime_type,
        size: msg.voice.file_size,
      });
    }

    if (msg.document) {
      attachments.push({
        type: 'file',
        url: msg.document.file_id,
        fileName: msg.document.file_name,
        mimeType: msg.document.mime_type,
        size: msg.document.file_size,
      });
    }

    if (msg.sticker) {
      attachments.push({
        type: 'sticker',
        url: msg.sticker.file_id,
        width: msg.sticker.width,
        height: msg.sticker.height,
      });
    }

    if (msg.location) {
      attachments.push({
        type: 'location',
        data: JSON.stringify({
          latitude: msg.location.latitude,
          longitude: msg.location.longitude,
        }),
      });
    }

    if (msg.contact) {
      attachments.push({
        type: 'contact',
        data: JSON.stringify({
          phoneNumber: msg.contact.phone_number,
          firstName: msg.contact.first_name,
          lastName: msg.contact.last_name,
        }),
      });
    }

    return attachments;
  }

  /**
   * Determine content type from message
   */
  private determineContentType(msg: TelegramMessage): ContentType {
    if (msg.photo) return 'image';
    if (msg.audio) return 'audio';
    if (msg.video) return 'video';
    if (msg.voice) return 'voice';
    if (msg.document) return 'file';
    if (msg.sticker) return 'sticker';
    if (msg.location) return 'location';
    if (msg.contact) return 'contact';
    if (msg.text?.startsWith('/')) return 'command';
    return 'text';
  }

  /**
   * Get Telegram parse mode
   */
  private getParseMode(
    mode?: 'markdown' | 'html' | 'plain'
  ): 'Markdown' | 'MarkdownV2' | 'HTML' | undefined {
    if (mode === 'plain') return undefined;
    if (mode === 'html') return 'HTML';
    if (mode === 'markdown') return this.telegramConfig.defaultParseMode ?? 'Markdown';
    return this.telegramConfig.defaultParseMode;
  }

  /**
   * Build inline keyboard from buttons
   */
  private buildKeyboard(buttons: MessageButton[]): TelegramInlineKeyboardMarkup {
    const keyboard: TelegramInlineKeyboardMarkup = {
      inline_keyboard: [],
    };

    // Create a row for each button (could be customized for multi-column layouts)
    for (const button of buttons) {
      const row: Array<{ text: string; url?: string; callback_data?: string }> = [];

      if (button.type === 'url' && button.url) {
        row.push({ text: button.text, url: button.url });
      } else if (button.type === 'callback' && button.data) {
        row.push({ text: button.text, callback_data: button.data });
      }

      if (row.length > 0) {
        keyboard.inline_keyboard.push(row);
      }
    }

    return keyboard;
  }

  /**
   * Voice note → text. A Telegram voice/audio message arrives with no text but a
   * voice attachment (file_id). Download it and transcribe it locally with
   * faster-whisper (offline, $0) so the agent receives a normal text message —
   * this is what lets you *talk* to the bot. No-op (and never throws) when there
   * is already text, no audio attachment, or local Whisper isn't installed.
   */
  private async markVoiceTranscriptionFailed(message: InboundMessage): Promise<void> {
    message.content = VOICE_TRANSCRIPTION_FAILED;
    const result = await this.send({
      channelId: message.channel.id,
      content: "Je n'ai pas pu transcrire ce message vocal. Envoie-le en texte, s'il te plaît.",
    });
    if (!result.success) {
      logger.warn(
        `[telegram] failed to notify user of voice transcription failure: ${result.error ?? 'unknown error'}`,
      );
    }
  }

  private async maybeTranscribeVoice(message: InboundMessage): Promise<void> {
    if (message.content && message.content.trim()) return;
    const audio = message.attachments?.find((a) => a.type === 'voice' || a.type === 'audio');
    if (!audio?.url) return;
    try {
      const { localWhisperAvailable, transcribeFile } = await import('../../voice/local-whisper.js');
      if (!localWhisperAvailable()) {
        logger.warn(
          '[telegram] voice note received but local Whisper is unavailable — install the ai-stack voice venv (faster-whisper) to enable speech',
        );
        await this.markVoiceTranscriptionFailed(message);
        return;
      }
      const fileUrl = await this.getFileUrl(audio.url);
      const res = await fetch(fileUrl);
      if (!res.ok) throw new Error(`download HTTP ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      const os = await import('node:os');
      const path = await import('node:path');
      const fs = await import('node:fs/promises');
      const tmp = path.join(os.tmpdir(), `cb-tg-voice-${message.id}.ogg`);
      await fs.writeFile(tmp, bytes);
      try {
        const text = await transcribeFile(tmp, process.env.CODEBUDDY_VOICE_CONTRACT === 'true' ? {} : { language: process.env.CODEBUDDY_VOICE_LANG || 'fr' });
        if (text && text.trim()) {
          message.content = text.trim();
          message.contentType = 'text';
          logger.info(`[telegram] voice note transcribed → "${message.content.slice(0, 60)}…"`);
        } else {
          await this.markVoiceTranscriptionFailed(message);
        }
      } finally {
        await fs.unlink(tmp).catch(() => undefined);
      }
    } catch (err) {
      logger.warn(
        `[telegram] voice transcription failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      await this.markVoiceTranscriptionFailed(message);
    }
  }

  /**
   * Answer by VOICE: synthesize `text` locally (Piper → OGG/Opus) and send it as
   * a Telegram voice note via multipart upload. Used to mirror the user's
   * modality — when they send a voice note, the bot can reply with one too.
   * Throws on failure so the caller keeps the text reply as the fallback.
   */
  async sendVoiceReply(channelId: string, text: string): Promise<void> {
    const { localTtsAvailable, synthesizeToOgg } = await import('../../voice/local-tts.js');
    if (!localTtsAvailable()) throw new Error('local TTS (Piper) unavailable');
    // Cap spoken length — a short reply is fine, avoid minutes of audio.
    const rendered = renderOutput(text, 'spoken');
    const spoken = rendered.length > 800 ? `${rendered.slice(0, 800)}…` : rendered;
    const ogg = await synthesizeToOgg(spoken);
    const fs = await import('node:fs/promises');
    try {
      const bytes = await fs.readFile(ogg);
      const form = new FormData();
      form.append('chat_id', channelId);
      form.append('voice', new Blob([bytes], { type: 'audio/ogg' }), 'voice.ogg');
      const url = `${resolveTelegramApiBase()}/bot${this.telegramConfig.token}/sendVoice`;
      const res = await fetch(url, { method: 'POST', body: form });
      if (!res.ok) throw new Error(`sendVoice HTTP ${res.status}`);
    } finally {
      await fs.unlink(ogg).catch(() => undefined);
    }
  }

  /**
   * Send a local image file (e.g. a chart the agent generated) to the chat as a
   * photo, via multipart sendPhoto. Lets the bot deliver visual artifacts.
   */
  async sendImageFile(channelId: string, imagePath: string, caption?: string): Promise<void> {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const bytes = await fs.readFile(imagePath);
    const ext = (path.extname(imagePath).slice(1) || 'png').toLowerCase();
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`;
    const form = new FormData();
    form.append('chat_id', channelId);
    if (caption) form.append('caption', caption.slice(0, 1024));
    form.append('photo', new Blob([bytes], { type: mime }), path.basename(imagePath));
    const url = `${resolveTelegramApiBase()}/bot${this.telegramConfig.token}/sendPhoto`;
    const res = await fetch(url, { method: 'POST', body: form });
    if (!res.ok) throw new Error(`sendPhoto HTTP ${res.status}`);
  }

  /**
   * Get file download URL
   */
  async getFileUrl(fileId: string): Promise<string> {
    const result = await this.apiRequest<{ file_path: string }>('getFile', {
      file_id: fileId,
    });
    return `${resolveTelegramApiBase()}/file/bot${this.telegramConfig.token}/${result.file_path}`;
  }

  /**
   * Answer callback query
   */
  async answerCallback(
    callbackId: string,
    options?: { text?: string; showAlert?: boolean }
  ): Promise<void> {
    await this.apiRequest('answerCallbackQuery', {
      callback_query_id: callbackId,
      text: options?.text,
      show_alert: options?.showAlert,
    });
  }

  /**
   * Edit message text
   */
  async editMessage(
    chatId: string,
    messageId: string,
    text: string,
    options?: { parseMode?: 'markdown' | 'html' | 'plain'; buttons?: MessageButton[] }
  ): Promise<void> {
    const params: Record<string, unknown> = {
      chat_id: chatId,
      message_id: parseInt(messageId, 10),
      text,
      parse_mode: this.getParseMode(options?.parseMode),
    };

    if (options?.buttons) {
      params.reply_markup = this.buildKeyboard(options.buttons);
    }

    await this.apiRequest('editMessageText', params);
  }

  /**
   * Delete message
   */
  async deleteMessage(chatId: string, messageId: string): Promise<void> {
    await this.apiRequest('deleteMessage', {
      chat_id: chatId,
      message_id: parseInt(messageId, 10),
    });
  }

  /**
   * Send typing indicator
   */
  async sendTyping(chatId: string): Promise<void> {
    await this.apiRequest('sendChatAction', {
      chat_id: chatId,
      action: 'typing',
    });
  }
}

export default TelegramChannel;
