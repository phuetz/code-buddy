/**
 * Multi-Channel Support
 *
 * Advanced enterprise architecture for multi-platform messaging support.
 * Provides unified interface for Telegram, Discord, Slack, and more.
 */

import { secretBoundary, boundaryDiagnostic } from '../security/secret-boundary.js';
import { isSecretBoundaryEnabled, rememberRuntimeSecret } from '../security/runtime-secrets.js';
import { ChannelOfflineDelivery } from './offline-delivery.js';
import { EventEmitter } from 'events';
import { logger } from '../utils/logger.js';
import { getGroupSecurity, type GroupMentionPolicy } from './group-security.js';
import { getSessionIsolator, resetSessionIsolator, SessionIsolator } from './session-isolation.js';
export { resetSessionIsolator, SessionIsolator };
import { getIdentityLinker, resetIdentityLinker, IdentityLinker, type CanonicalIdentity, type ChannelIdentity } from './identity-links.js';
export { getIdentityLinker, resetIdentityLinker, IdentityLinker };
export type { CanonicalIdentity, ChannelIdentity };

// ============================================================================
// Types
// ============================================================================

/**
 * Supported channel types
 */
export type ChannelType =
  | 'telegram'
  | 'discord'
  | 'slack'
  | 'whatsapp'
  | 'signal'
  | 'matrix'
  | 'google-chat'
  | 'teams'
  | 'webchat'
  | 'dingtalk'
  | 'wecom'
  | 'weixin'
  | 'qq'
  | 'line'
  | 'nostr'
  | 'zalo'
  | 'mattermost'
  | 'nextcloud-talk'
  | 'twilio-voice'
  | 'imessage'
  | 'irc'
  | 'feishu'
  | 'synology-chat'
  | 'ntfy'
  | 'twitch'
  | 'tlon'
  | 'gmail'
  | 'cli'
  | 'web'
  | 'api';

/**
 * Message direction
 */
export type MessageDirection = 'inbound' | 'outbound';

/**
 * Message content type
 */
export type ContentType =
  | 'text'
  | 'image'
  | 'audio'
  | 'video'
  | 'file'
  | 'location'
  | 'contact'
  | 'sticker'
  | 'voice'
  | 'command';

/**
 * User/sender information
 */
export interface ChannelUser {
  /** User ID on the channel */
  id: string;
  /** Username or handle */
  username?: string;
  /** Display name */
  displayName?: string;
  /** Profile picture URL */
  avatarUrl?: string;
  /** Is this a bot */
  isBot?: boolean;
  /** Is this the channel owner/admin */
  isAdmin?: boolean;
  /** Raw platform-specific data */
  raw?: unknown;
}

/**
 * Channel/chat information
 */
export interface ChannelInfo {
  /** Channel ID */
  id: string;
  /** Channel type */
  type: ChannelType;
  /** For multi-bot channels (e.g. Telegram), the id of the bot that received
   *  this message — used to isolate sessions and select a per-bot persona. */
  botId?: string;
  /** Channel name */
  name?: string;
  /** Is this a direct message */
  isDM?: boolean;
  /** Is this a group chat */
  isGroup?: boolean;
  /** Number of participants */
  participantCount?: number;
  /** Channel description */
  description?: string;
  /** Raw platform-specific data */
  raw?: unknown;
}

/**
 * Attachment in a message
 */
export interface MessageAttachment {
  /** Attachment type */
  type: ContentType;
  /** URL to the attachment */
  url?: string;
  /** Local file path */
  filePath?: string;
  /** Base64 encoded data */
  data?: string;
  /** MIME type */
  mimeType?: string;
  /** File name */
  fileName?: string;
  /** File size in bytes */
  size?: number;
  /** Duration for audio/video */
  duration?: number;
  /** Dimensions for images/videos */
  width?: number;
  height?: number;
  /** Caption */
  caption?: string;
}

/**
 * Incoming message
 */
export interface InboundMessage {
  /** Message ID */
  id: string;
  /** Channel info */
  channel: ChannelInfo;
  /** Sender info */
  sender: ChannelUser;
  /** Message content */
  content: string;
  /** Content type */
  contentType: ContentType;
  /** Attachments */
  attachments?: MessageAttachment[];
  /** Reply to message ID */
  replyTo?: string;
  /** Timestamp */
  timestamp: Date;
  /** Is this a command (starts with /) */
  isCommand?: boolean;
  /** Command name if isCommand */
  commandName?: string;
  /** Command arguments if isCommand */
  commandArgs?: string[];
  /** Thread/topic ID */
  threadId?: string;
  /** Session isolation key (computed by SessionIsolator) */
  sessionKey?: string;
  /** Raw platform message */
  raw?: unknown;
}

/**
 * Outgoing message
 */
export interface OutboundMessage {
  /** Transient preview/notice: never retain for offline delivery. */
  ephemeral?: boolean;
  /** Target channel */
  channelId: string;
  /** Message content */
  content: string;
  /** Content type */
  contentType?: ContentType;
  /** Attachments */
  attachments?: MessageAttachment[];
  /** Reply to message ID */
  replyTo?: string;
  /** Thread/topic ID */
  threadId?: string;
  /** Parse mode (markdown, html, plain) */
  parseMode?: 'markdown' | 'html' | 'plain';
  /** Disable link preview */
  disablePreview?: boolean;
  /** Silent message (no notification) */
  silent?: boolean;
  /** Buttons/keyboard */
  buttons?: MessageButton[];
  /** Channel-specific data passthrough (Native Engine v2026.3.12 alignment) */
  channelData?: {
    telegram?: {
      /** Full inert widget document to render locally before sendPhoto. */
      widgetHtml?: string;
      /** Structured widget payload, rendered through the shared widget registry. */
      data?: unknown;
    };
    slack?: {
      blocks?: unknown[];
    };
    [channel: string]: unknown;
  };
}

/**
 * Interactive button
 */
export interface MessageButton {
  /** Button text */
  text: string;
  /** Button type */
  type: 'url' | 'callback' | 'reply';
  /** URL for url type */
  url?: string;
  /** Callback data */
  data?: string;
}

/**
 * Message delivery result
 */
export interface DeliveryResult {
  /** Success flag */
  success: boolean;
  /** Sent message ID */
  messageId?: string;
  /** Error message if failed */
  error?: string;
  /** Timestamp */
  timestamp: Date;
  /** This call did not send; the message remains (or was already) in the queue */
  queued?: boolean;
  /** Messages actually handed to a channel during this drain */
  sent?: number;
  /** Messages whose channel.send reported failure during this drain */
  failed?: number;
}

/**
 * Channel status
 */
export interface ChannelStatus {
  /** Channel type */
  type: ChannelType;
  /** Is connected */
  connected: boolean;
  /** Is authenticated */
  authenticated: boolean;
  /** Last activity time */
  lastActivity?: Date;
  /** Last successful long-poll request, for polling-based channels */
  lastSuccessfulPoll?: Date;
  /** Error if any */
  error?: string;
  /** Additional info */
  info?: Record<string, unknown>;
}

/**
 * Channel configuration
 */
export interface ChannelConfig {
  /** Channel type */
  type: ChannelType;
  /** Is enabled */
  enabled: boolean;
  /** API token/key */
  token?: string;
  /** Webhook URL */
  webhookUrl?: string;
  /** Allowed users (for security) */
  allowedUsers?: string[];
  /** Allowed channels */
  allowedChannels?: string[];
  /** Auto-reply enabled */
  autoReply?: boolean;
  /** Rate limit (messages per minute) */
  rateLimit?: number;
  /** Custom options, including groupSecurity: { requireMention?, mentionPatterns? }. */
  options?: Record<string, unknown>;
}

/**
 * Channel events
 */
export interface ChannelEvents {
  'message': (message: InboundMessage) => void;
  'command': (message: InboundMessage) => void;
  'connected': (channel: ChannelType) => void;
  'disconnected': (channel: ChannelType, error?: Error) => void;
  'error': (channel: ChannelType, error: Error) => void;
  'typing': (channel: ChannelInfo, user: ChannelUser) => void;
  'reaction': (channel: ChannelInfo, messageId: string, emoji: string, user: ChannelUser) => void;
}

// ============================================================================
// Session Key Helper
// ============================================================================

/**
 * Generate a session key for an inbound message using the SessionIsolator.
 *
 * This is a convenience function that uses the singleton SessionIsolator
 * to compute a session key from the message's channel and sender info.
 * Returns undefined if session isolation is not available.
 *
 * @param message - The inbound message to generate a key for
 * @param accountId - Optional bot account ID for multi-account setups
 * @returns The session key string, or undefined if isolation fails
 */
export function getSessionKey(message: InboundMessage, accountId?: string): string | undefined {
  try {
    const isolator = getSessionIsolator();
    return isolator.getSessionKey(message, accountId);
  } catch {
    return undefined;
  }
}

// ============================================================================
// Identity Resolution Helper
// ============================================================================

/**
 * Resolve the canonical identity for an inbound message's sender.
 *
 * Uses the singleton IdentityLinker to look up cross-channel identity links.
 * Returns null if no canonical identity exists for the sender.
 *
 * @param message - The inbound message whose sender to resolve
 * @returns The canonical identity, or null if no link exists
 */
export function getCanonicalIdentity(message: InboundMessage): CanonicalIdentity | null {
  try {
    const linker = getIdentityLinker();
    return linker.resolve({
      channelType: message.channel.type,
      peerId: message.sender.id,
    });
  } catch {
    return null;
  }
}

// ============================================================================
// Peer Routing Helper
// ============================================================================

import { getPeerRouter, resetPeerRouter } from './peer-routing.js';
export { getPeerRouter, resetPeerRouter };
import type { ResolvedRoute, RouteAgentConfig } from './peer-routing.js';
export type { ResolvedRoute, PeerRouter, RouteAgentConfig } from './peer-routing.js';

/**
 * Resolve the best route for an inbound message using the singleton PeerRouter.
 *
 * This is a convenience function similar to `getSessionKey()` and
 * `checkDMPairing()`. It delegates to the singleton PeerRouter and
 * returns the resolved route (or null if no route matches).
 *
 * @param message - The inbound message to resolve a route for
 * @param accountId - Optional bot account ID for multi-account setups
 * @returns The resolved route with agent config, or null if no route matches
 */
export function resolveRoute(message: InboundMessage, accountId?: string): ResolvedRoute | null {
  try {
    const router = getPeerRouter();
    return router.resolve(message, accountId);
  } catch {
    return null;
  }
}

/**
 * Get the effective agent configuration for an inbound message.
 *
 * Resolves the route and merges the matched agent config with defaults.
 * Always returns a config object (falls back to default if no route matches).
 *
 * @param message - The inbound message to get config for
 * @param accountId - Optional bot account ID for multi-account setups
 * @returns The effective agent configuration
 */
export function getRouteAgentConfig(message: InboundMessage, accountId?: string): RouteAgentConfig {
  try {
    const router = getPeerRouter();
    return router.getAgentConfig(message, accountId);
  } catch {
    return {};
  }
}

// ============================================================================
// Inbound allowlist (fail-closed for Telegram / Discord / Slack)
// ============================================================================

export function normalizeChannelIdentity(value: string): string {
  return value.trim().replace(/^@/, '').toLowerCase();
}

export function isOnStaticAllowlist(
  allowedUsers: readonly string[] | undefined,
  identities: Array<string | null | undefined>,
): boolean {
  if (!allowedUsers || allowedUsers.length === 0) return false;
  const allowed = new Set(allowedUsers.map(normalizeChannelIdentity));
  for (const identity of identities) {
    if (!identity) continue;
    if (allowed.has(normalizeChannelIdentity(identity))) return true;
  }
  return false;
}

export type InboundSenderAccess = 'allow' | 'pair' | 'refuse' | 'ignore';

/**
 * Group access uses the stable sender id (first identity), never a username.
 * Unknown group senders are ignored, including with an empty allowlist.
 * Pairing requests can only originate in direct messages.
 */
export function resolveInboundSenderAccess(options: {
  allowedUsers?: string[];
  /** Stable sender id first, followed by optional usernames for DMs. */
  identities: Array<string | null | undefined>;
  pairingRequired: boolean;
  pairingApproved?: boolean;
  /** `false` for a group/guild/channel message; omitted when unknown. */
  isDirect?: boolean;
}): InboundSenderAccess {
  if (options.isDirect === false) {
    if (isOnStaticAllowlist(options.allowedUsers, [options.identities[0]])) return 'allow';
    return !options.allowedUsers?.length && options.pairingApproved ? 'allow' : 'ignore';
  }
  if (isOnStaticAllowlist(options.allowedUsers, options.identities)) return 'allow';
  if (options.pairingRequired) return options.pairingApproved ? 'allow' : 'pair';
  return 'refuse';
}

// ============================================================================
// Base Channel Class
// ============================================================================

function parseGroupMentionPolicy(value: unknown): GroupMentionPolicy {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Channel options.groupSecurity must be an object');
  }
  const policy = value as Record<string, unknown>;
  if (policy.requireMention !== undefined && typeof policy.requireMention !== 'boolean') {
    throw new Error('Channel options.groupSecurity.requireMention must be a boolean');
  }
  if (policy.mentionPatterns !== undefined && (
    !Array.isArray(policy.mentionPatterns)
    || !policy.mentionPatterns.every((pattern: unknown) => typeof pattern === 'string' && pattern.trim().length > 0)
  )) {
    throw new Error('Channel options.groupSecurity.mentionPatterns must be an array of nonempty strings');
  }
  return {
    requireMention: policy.requireMention as boolean | undefined,
    mentionPatterns: (policy.mentionPatterns as string[] | undefined)?.map(pattern => pattern.trim()),
  };
}

/**
 * Abstract base class for channel implementations
 */
export abstract class BaseChannel extends EventEmitter {
  readonly type: ChannelType;
  protected config: ChannelConfig;
  protected status: ChannelStatus;
  private inboundDecisions = new WeakMap<InboundMessage, boolean>();
  private readonly groupMentionPolicy: GroupMentionPolicy;

  constructor(type: ChannelType, config: ChannelConfig) {
    super();
    this.type = type;
    this.config = config;
    this.groupMentionPolicy = parseGroupMentionPolicy(config.options?.groupSecurity);
    if (isSecretBoundaryEnabled()) {
      for (const [name, value] of Object.entries(config)) {
        if (typeof value === 'string' && /token|secret|password|apiKey/i.test(name)) rememberRuntimeSecret(value);
      }
    }
    this.status = {
      type,
      connected: false,
      authenticated: false,
    };
  }

  /**
   * Connect to the channel
   */
  abstract connect(): Promise<void>;

  /**
   * Disconnect from the channel
   */
  abstract disconnect(): Promise<void>;

  /**
   * Send a message
   */
  abstract send(message: OutboundMessage): Promise<DeliveryResult>;

  /**
   * Get channel status
   */
  getStatus(): ChannelStatus {
    return { ...this.status };
  }

  /**
   * Static allowlist from config (empty when unset). Public so the inbound
   * AI handler can skip DM pairing for an already-listed sender.
   */
  getAllowedUsers(): string[] {
    return this.config.allowedUsers ? [...this.config.allowedUsers] : [];
  }

  /** Use identities learned by getMe, Discord READY or Slack auth.test. */
  private getNativeMentionPatterns(): string[] {
    const info = this.status.info;
    if (this.type === 'telegram' && typeof info?.botUsername === 'string' && info.botUsername) {
      return [`@${info.botUsername}`];
    }
    if (this.type === 'discord' && typeof info?.botId === 'string' && info.botId) {
      return [`<@${info.botId}>`, `<@!${info.botId}>`];
    }
    if (this.type === 'slack' && typeof info?.botId === 'string' && info.botId) {
      return [`<@${info.botId}>`];
    }
    return [];
  }

  /**
   * Platform signal that a group message is addressed to this bot without a
   * text mention (e.g. a reply to one of the bot's own messages). It only
   * relaxes the mention requirement: the sender filter has already run, and
   * the blocklist and rate limit still apply.
   */
  protected isNativelyAddressed(_message: InboundMessage): boolean {
    return false;
  }

  /** Buttons and slash commands accepted by `checkInteractionAccess`: they address the bot by nature. */
  private acceptedInteractions = new WeakSet<InboundMessage>();

  /**
   * Whether a sender is paired and not blocked. Reads the saved list first:
   * nothing else loads it for a group after a restart.
   */
  protected async isPairedSender(type: ChannelType, senderId: string | undefined): Promise<boolean> {
    if (!senderId) return false;
    const pairing = getDMPairing();
    return await pairing.isSenderApproved(type, senderId) && !pairing.isBlocked(`${type}:${senderId}`);
  }

  /**
   * Sender decision for a button or a slash command: the same rules as a text
   * message (allowed channels, static allowlist, DM pairing, silent refusal in
   * groups). `reply` is the text to show, when there is one.
   */
  protected async checkInteractionAccess(
    message: InboundMessage,
    identities: Array<string | undefined> = [message.sender.id],
  ): Promise<{ allowed: boolean; reply?: string; approvalOwner?: boolean }> {
    const accept = () => {
      this.acceptedInteractions.add(message);
      return { allowed: true };
    };
    const { channel, sender } = message;
    if (!sender.id || !this.isChannelAllowed(channel.id)) return { allowed: false };
    const pairing = getDMPairing();
    // Owners named for approvals may answer an approval, and nothing else.
    const owners = (this.config.options as { approvalOwners?: unknown } | undefined)?.approvalOwners;
    if (/^\/(?:approve|deny)\s/i.test(message.content) && Array.isArray(owners) && owners.includes(sender.id)
      && !pairing.isBlocked(`${channel.type}:${sender.id}`)) return { ...accept(), approvalOwner: true };
    const access = resolveInboundSenderAccess({
      allowedUsers: this.config.allowedUsers,
      identities,
      pairingRequired: pairing.requiresPairing(channel.type),
      pairingApproved: await this.isPairedSender(channel.type, sender.id),
      isDirect: channel.isDM === true,
    });
    if (access === 'allow') return accept();
    if (access === 'ignore') return { allowed: false };
    if (access === 'refuse') return { allowed: false, reply: UNPAIRED_SENDER_REPLY };
    const status = await checkDMPairing(message, this.getAllowedUsers());
    if (status.approved) return accept();
    const reply = pairing.getPairingMessage(status) || (status.silent ? undefined : UNPAIRED_SENDER_REPLY);
    return { allowed: false, ...(reply ? { reply } : {}) };
  }

  /** Gate one inbound message once, including its paired message/command events. */
  acceptsInboundMessage(message: InboundMessage): boolean {
    const cached = this.inboundDecisions.get(message);
    if (cached !== undefined) return cached;
    const patterns = this.groupMentionPolicy.mentionPatterns ?? this.getNativeMentionPatterns();
    // Without a known native identity, don't silently require guessed aliases.
    // A persisted per-channel policy can still opt in with explicit patterns.
    const requireMention = this.groupMentionPolicy.requireMention ?? patterns.length > 0;
    const result = getGroupSecurity().shouldProcess(message, {
      mentionPatterns: patterns,
      requireMention: requireMention && !this.acceptedInteractions.has(message) && !this.isNativelyAddressed(message),
    });
    this.inboundDecisions.set(message, result.allowed);
    return result.allowed;
  }

  /**
   * Check if user is allowed.
   * Empty allowlist remains a no-op here (legacy channels); Telegram/Discord/Slack
   * inbound uses `resolveInboundSenderAccess` which is fail-closed.
   */
  isUserAllowed(userId: string): boolean {
    if (!this.config.allowedUsers || this.config.allowedUsers.length === 0) {
      return true;
    }
    return isOnStaticAllowlist(this.config.allowedUsers, [userId]);
  }

  /**
   * Check if channel is allowed
   */
  isChannelAllowed(channelId: string): boolean {
    if (!this.config.allowedChannels || this.config.allowedChannels.length === 0) {
      return true;
    }
    return this.config.allowedChannels.includes(channelId);
  }

  /**
   * Parse command from message
   */
  protected parseCommand(message: InboundMessage): InboundMessage {
    if (message.content.startsWith('/')) {
      const parts = message.content.slice(1).split(/\s+/);
      return {
        ...message,
        isCommand: true,
        commandName: parts[0],
        commandArgs: parts.slice(1),
      };
    }
    return message;
  }

  /**
   * Format message for sending
   */
  protected formatMessage(content: string, parseMode?: 'markdown' | 'html' | 'plain'): string {
    if (parseMode === 'plain') {
      // Strip markdown/html
      return content
        .replace(/[*_`~]/g, '')
        .replace(/<[^>]+>/g, '');
    }
    return content;
  }
}

// ============================================================================
// Mock Channel (for testing)
// ============================================================================

export class MockChannel extends BaseChannel {
  private messages: InboundMessage[] = [];
  private sentMessages: OutboundMessage[] = [];

  constructor(config: Partial<ChannelConfig> = {}) {
    const channelType = config.type || 'cli';
    super(channelType, {
      type: channelType,
      enabled: true,
      ...config,
    });
  }

  async connect(): Promise<void> {
    this.status.connected = true;
    this.status.authenticated = true;
    this.emit('connected', this.type);
  }

  async disconnect(): Promise<void> {
    this.status.connected = false;
    this.emit('disconnected', this.type);
  }

  async send(message: OutboundMessage): Promise<DeliveryResult> {
    this.sentMessages.push(message);
    return {
      success: true,
      messageId: `mock-${Date.now()}`,
      timestamp: new Date(),
    };
  }

  /**
   * Simulate receiving a message
   */
  simulateMessage(content: string, options: Partial<InboundMessage> = {}): InboundMessage {
    const message: InboundMessage = {
      id: `msg-${Date.now()}`,
      channel: {
        id: 'mock-channel',
        type: 'cli',
        name: 'Mock Channel',
      },
      sender: {
        id: 'mock-user',
        username: 'testuser',
        displayName: 'Test User',
      },
      content,
      contentType: 'text',
      timestamp: new Date(),
      ...options,
    };

    const parsed = this.parseCommand(message);
    this.messages.push(parsed);
    this.emit('message', parsed);

    if (parsed.isCommand) {
      this.emit('command', parsed);
    }

    return parsed;
  }

  /**
   * Get received messages
   */
  getMessages(): InboundMessage[] {
    return [...this.messages];
  }

  /**
   * Get sent messages
   */
  getSentMessages(): OutboundMessage[] {
    return [...this.sentMessages];
  }

  /**
   * Clear messages
   */
  clear(): void {
    this.messages = [];
    this.sentMessages = [];
  }
}

// ============================================================================
// Channel Manager
// ============================================================================

/**
 * Manages multiple channels
 */
export class ChannelManager extends EventEmitter {
  private connectingAll = false;
  private offlineDelivery = new Map<ChannelType, ChannelOfflineDelivery>();
  private channels: Map<ChannelType, BaseChannel> = new Map();
  private boundaryChannels = new WeakSet<BaseChannel>();
  private messageHandlers: Array<(message: InboundMessage, channel: BaseChannel) => Promise<void>> = [];

  /**
   * Register a channel
   */
  registerChannel(channel: BaseChannel): void {
    if (this.channels.has(channel.type)) this.unregisterChannel(channel.type);
    if (isSecretBoundaryEnabled() && !this.boundaryChannels.has(channel)) {
      const send = channel.send.bind(channel);
      channel.send = async message => {
        const safe = secretBoundary(message); // outside catch: failure blocks transport
        if (isSecretBoundaryEnabled() && (safe.channelId !== message.channelId || safe.threadId !== message.threadId || safe.replyTo !== message.replyTo)) {
          throw new Error('Secret boundary refused sensitive message routing');
        }
        try {
          return secretBoundary(await send(safe));
        } catch (error) {
          if (!isSecretBoundaryEnabled()) throw error;
          throw new Error(boundaryDiagnostic(error));
        }
      };
      this.boundaryChannels.add(channel);
    }
    this.channels.set(channel.type, channel);
    if (process.env.CODEBUDDY_CHANNEL_OFFLINE_QUEUE === 'true') {
      this.offlineDelivery.set(channel.type, new ChannelOfflineDelivery(channel));
    }

    // Forward events
    channel.on('message', (message: InboundMessage) => {
      if (!channel.acceptsInboundMessage(message)) return;
      this.emit('message', message, channel);
      this.handleMessage(message, channel);
    });

    channel.on('command', (message: InboundMessage) => {
      if (!channel.acceptsInboundMessage(message)) return;
      this.emit('command', message, channel);
    });

    channel.on('connected', (type: ChannelType) => {
      this.emit('channel-connected', type);
      if (!this.connectingAll) void this.offlineDelivery.get(type)?.flush();
    });

    channel.on('disconnected', (type: ChannelType, error?: Error) => {
      this.emit('channel-disconnected', type, error);
    });

    channel.on('error', (type: ChannelType, error: Error) => {
      this.emit('channel-error', type, error);
    });
  }

  /**
   * Unregister a channel
   */
  unregisterChannel(type: ChannelType): void {
    const channel = this.channels.get(type);
    if (channel) {
      this.offlineDelivery.get(type)?.dispose();
      this.offlineDelivery.delete(type);
      channel.removeAllListeners();
      this.channels.delete(type);
    }
  }

  /**
   * Get a channel
   */
  getChannel(type: ChannelType): BaseChannel | undefined {
    return this.channels.get(type);
  }

  /**
   * Get all channels
   */
  getAllChannels(): BaseChannel[] {
    return Array.from(this.channels.values());
  }

  /**
   * Connect all channels
   */
  async connectAll(): Promise<void> {
    this.connectingAll = true;
    try {
      await Promise.all(Array.from(this.channels.values(), (channel) => channel.connect()));
    } finally {
      this.connectingAll = false;
    }
    await Promise.all(Array.from(this.offlineDelivery.values(), (delivery) => delivery.flush()));
  }

  /**
   * Disconnect all channels
   */
  async disconnectAll(): Promise<void> {
    const promises = Array.from(this.channels.values()).map(c => c.disconnect());
    await Promise.all(promises);
  }

  /**
   * Get status of all channels
   */
  getStatus(): Record<ChannelType, ChannelStatus> {
    const status: Record<string, ChannelStatus> = {};
    for (const [type, channel] of this.channels) {
      status[type] = channel.getStatus();
    }
    return status as Record<ChannelType, ChannelStatus>;
  }

  /**
   * Send to a specific channel
   */
  async send(type: ChannelType, message: OutboundMessage): Promise<DeliveryResult> {
    const channel = this.channels.get(type);
    if (!channel) {
      return {
        success: false,
        error: `Channel ${type} not found`,
        timestamp: new Date(),
      };
    }
    return channel.send(message);
  }

  /**
   * Broadcast to all connected channels
   */
  async broadcast(message: Omit<OutboundMessage, 'channelId'>): Promise<Map<ChannelType, DeliveryResult>> {
    const results = new Map<ChannelType, DeliveryResult>();

    for (const [type, channel] of this.channels) {
      if (channel.getStatus().connected) {
        const result = await channel.send({
          ...message,
          channelId: '*', // Will be handled by each channel
        });
        results.set(type, result);
      }
    }

    return results;
  }

  /**
   * Add message handler
   */
  onMessage(handler: (message: InboundMessage, channel: BaseChannel) => Promise<void>): void {
    this.messageHandlers.push(handler);
  }

  /**
   * Handle incoming message
   */
  private async handleMessage(message: InboundMessage, channel: BaseChannel): Promise<void> {
    for (const handler of this.messageHandlers) {
      try {
        await handler(message, channel);
      } catch (error) {
        this.emit('error', channel.type, error);
      }
    }
  }

  // =========================================================================
  // Proactive Messaging (Phase 4 - Iteration 4)
  // =========================================================================

  private outgoingQueue: Array<{ type: ChannelType; message: OutboundMessage; priority: number }> = [];
  private processingQueue: boolean = false;

  /**
   * Send a message to a user across channels with priority
   */
  async sendToUser(
    channelType: ChannelType,
    channelId: string,
    content: string,
    priority: 'low' | 'normal' | 'high' | 'urgent' = 'normal'
  ): Promise<DeliveryResult> {
    const priorityMap = { low: 0, normal: 1, high: 2, urgent: 3 };
    const message: OutboundMessage = {
      channelId,
      content,
      silent: priority === 'low',
    };

    this.outgoingQueue.push({ type: channelType, message, priority: priorityMap[priority] });
    // Sort by priority descending
    this.outgoingQueue.sort((a, b) => b.priority - a.priority);

    return this.processQueue();
  }

  /**
   * Process the outgoing message queue
   */
  private async processQueue(): Promise<DeliveryResult> {
    if (this.processingQueue || this.outgoingQueue.length === 0) {
      logger.debug('Channel outgoing queue not drained in this call', {
        processing: this.processingQueue,
        queued: this.outgoingQueue.length,
      });
      return { success: false, queued: true, sent: 0, failed: 0, timestamp: new Date() };
    }

    this.processingQueue = true;
    let lastResult: DeliveryResult = { success: true, timestamp: new Date() };
    let sent = 0;
    let failed = 0;

    try {
      while (this.outgoingQueue.length > 0) {
        const item = this.outgoingQueue.shift()!;
        lastResult = await this.send(item.type, item.message);
        this.emit('message:sent', { type: item.type, result: lastResult });
        if (lastResult.success) {
          sent++;
        } else {
          failed++;
        }
      }
    } finally {
      this.processingQueue = false;
    }

    return {
      success: failed === 0,
      sent,
      failed,
      messageId: lastResult.messageId,
      error: lastResult.error,
      timestamp: lastResult.timestamp,
    };
  }

  /**
   * Shutdown
   */
  async shutdown(): Promise<void> {
    await this.disconnectAll();
    this.channels.clear();
    this.messageHandlers = [];
    this.removeAllListeners();
  }
}

// ============================================================================
// Singleton
// ============================================================================

let managerInstance: ChannelManager | null = null;

export function getChannelManager(): ChannelManager {
  if (!managerInstance) {
    managerInstance = new ChannelManager();
  }
  return managerInstance;
}

export function resetChannelManager(): void {
  if (managerInstance) {
    managerInstance.shutdown().catch((err) => {
      logger.debug('Channel manager shutdown error (ignored)', { error: err instanceof Error ? err.message : String(err) });
    });
    managerInstance = null;
  }
}

// ============================================================================
// Re-exports
// ============================================================================

// ============================================================================
// Lane Queue Helpers
// ============================================================================

import { LaneQueue } from '../concurrency/lane-queue.js';
import type { TaskOptions } from '../concurrency/lane-queue.js';

/** Dedicated LaneQueue instance for channel message processing */
let channelLaneQueue: LaneQueue | null = null;

/**
 * Get the singleton LaneQueue for channel message processing.
 *
 * This is separate from the agent executor's lane queue so that
 * channel-level serialization and tool-level serialization each
 * have their own queue configurations.
 */
export function getChannelLaneQueue(): LaneQueue {
  if (!channelLaneQueue) {
    channelLaneQueue = new LaneQueue({
      maxParallel: 3,
      defaultTimeout: 120000, // 2 minutes for message processing
      maxPending: 200,
    });
  }
  return channelLaneQueue;
}

/**
 * Reset the channel lane queue (for testing).
 */
export function resetChannelLaneQueue(): void {
  if (channelLaneQueue) {
    channelLaneQueue.clear();
  }
  channelLaneQueue = null;
}

/**
 * Enqueue a message handler for serial execution within a session.
 *
 * Messages for the same session key are processed one at a time
 * (serial by default). Different sessions run in parallel.
 *
 * @param sessionKey - The session key used as the lane ID
 * @param handler - Async function to process the message
 * @param options - Optional task options (e.g., timeout, priority)
 * @returns Promise that resolves with the handler's return value
 */
export function enqueueMessage<T>(
  sessionKey: string,
  handler: () => Promise<T>,
  options?: TaskOptions,
): Promise<T> {
  const queue = getChannelLaneQueue();
  return queue.enqueue(sessionKey, handler, {
    category: 'channel-message',
    ...options,
  });
}

// ============================================================================
// DM Pairing Helper
// ============================================================================

import { DMPairingManager, getDMPairing, resetDMPairing, UNPAIRED_SENDER_REPLY } from './dm-pairing.js';
import type { PairingStatus } from './dm-pairing.js';
export { DMPairingManager, getDMPairing, resetDMPairing, UNPAIRED_SENDER_REPLY };
export type { PairingStatus };

/**
 * Check sender approval. Groups never create a pairing request: they require
 * a stable sender id on the adapter's static allowlist or a prior DM pairing,
 * even when DM pairing is disabled. Private messages retain their policy.
 *
 * @param message - The inbound message to check
 * @returns PairingStatus indicating approval state and pairing code if needed
 */
export async function checkDMPairing(message: InboundMessage, allowedUsers?: readonly string[]): Promise<PairingStatus> {
  const pairing = getDMPairing();

  if (message.channel.isGroup || message.channel.isDM === false) {
    const senderId = message.sender.id;
    const channelType = message.channel.type;
    const approved = Boolean(senderId) && !pairing.isBlocked(`${channelType}:${senderId}`) && (
      isOnStaticAllowlist(allowedUsers, [senderId]) || pairing.isApproved(channelType, senderId)
    );
    return { approved, ...(!approved ? { silent: true } : {}), senderId, channelType };
  }

  // If pairing is not enabled, always approve
  if (!pairing.requiresPairing(message.channel.type)) {
    return {
      approved: true,
      senderId: message.sender.id,
      channelType: message.channel.type,
    };
  }

  // Group, guild or channel message: pairing is still the access control, so
  // only an already paired sender gets through (audit 2026-10-21, finding 8).
  // Anyone else is ignored silently — no pairing code in a shared chat, no
  // reply for each message of each stranger.
  if (!message.channel.isDM) {
    const approved = await pairing.isSenderApproved(message.channel.type, message.sender.id);
    return approved
      ? { approved: true, senderId: message.sender.id, channelType: message.channel.type }
      : { approved: false, silent: true, senderId: message.sender.id, channelType: message.channel.type };
  }

  return pairing.checkSender(message);
}
