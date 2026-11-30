import type { TelegramRunWidget } from '../../channels/telegram/widget-run.js';
import { renderOutput } from '../../conversation/output-presentation.js';
/**
 * Channel Management Handlers
 *
 * CLI handlers for `buddy channels` command.
 * Manages channel connections (Telegram, Discord, Slack, etc.)
 */

import { secretBoundary } from '../../security/secret-boundary.js';
import fs from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import { InboundControlRegistry, InboundTurnCancelled, type InboundGeneration } from '../../channels/inbound-control.js';
import type { InboundRobotGuard } from '../../channels/inbound-robot-guard.js';
import type { BaseChannel, InboundMessage } from '../../channels/core.js';
import type { ChatEntry } from '../../agent/types.js';
import type { CodeBuddyMessage } from '../../codebuddy/client.js';
import type { CompanionRuntimeRoute } from '../../conversation/companion-model-routing.js';
import type { PreparedConversationTurn } from '../../conversation/conversation-orchestrator.js';
import {
  deriveArgumentObligations,
  isRuntimeEvidenceVerificationRequest,
} from '../../conversation/argument-obligations.js';
import { shouldRunSemanticResponseGate } from '../../conversation/semantic-response-gate.js';
import type { ConversationTurn } from '../../conversation/types.js';
import type { MessagingArchiveSealer, MessagingSessionResetPolicy } from '../../channels/messaging-session-reset.js';
import type { SessionFileCopy } from '../../persistence/session-store.js';
import {
  MODEL_NAME_PATTERN,
  clearSessionModelOverride,
  getSessionModelOverride,
  resolveChannelModel,
  setSessionModelOverride,
  __resetSessionModelOverridesForTests,
} from '../../channels/channel-model-override.js';
import { isInternalStreamContent } from '../../utils/internal-stream-content.js';
import { logger } from '../../utils/logger.js';
import { channelEnvToken, resolveChannelSecret } from '../../channels/resolve-channel-secret.js';
import type { ModelEgress } from '../../providers/model-egress.js';
import {
  getChannelCognitivePort,
  type ChannelCognitiveTurn,
} from '../../channels/channel-cognitive-port.js';
import {
  assembleCompanionChannelPrompt,
  channelWaitNoticeMs,
  companionWaitNoticeText,
  isCompanionSurfaceEnabled,
  shouldUseCompanionChannelProfile,
} from '../../channels/companion-channel-profile.js';
import { runCompanionChannelTurn } from '../../channels/companion-channel-turn.js';
import { DEFAULT_CHANNEL_TURN_TIMEOUT_MS } from '../../channels/channel-turn-timeout.js';
import { speakChannelProviderFailure } from '../../channels/provider-failure-speech.js';
import {
  ChannelStreamEditor,
  createChannelStreamEditTarget,
  isChannelStreamEditsEnabled,
} from '../../channels/stream-edits.js';
import { channelSessionKey, rotateChannelSession } from '../../channels/channel-session-control.js';
import { StreamingChunker, getChannelPolicy } from '../../channels/streaming-policy.js';
import { prependUserFacingFailoverNotice } from '../../providers/provider-failover-user-notice.js';

interface ChannelOptions {
  type?: string;
  config?: string;
  /** Select one named instance when a config contains several entries of the same type. */
  instance?: string;
  json?: boolean;
}

interface ChannelConfigEntry {
  type: string;
  enabled: boolean;
  token?: string;
  webhookUrl?: string;
  allowedUsers?: string[];
  allowedChannels?: string[];
  options?: Record<string, unknown>;
}

interface ChannelsConfig {
  channels: ChannelConfigEntry[];
}

interface AgentHistoryRestorer {
  historyManager: {
    setChatHistory(history: ChatEntry[]): void;
    setMessages(messages: CodeBuddyMessage[]): void;
  };
}

export interface ChannelStatusReport {
  kind: 'codebuddy_channel_status';
  schemaVersion: 1;
  generatedAt: string;
  config: {
    path?: string;
    configuredCount: number;
    enabledCount: number;
    disabledCount: number;
    channels: Array<{
      type: string;
      enabled: boolean;
      hasToken: boolean;
      hasWebhookUrl: boolean;
      allowedUsersCount: number;
      allowedChannelsCount: number;
      optionKeys: string[];
    }>;
  };
  runtime: {
    registeredCount: number;
    connectedCount: number;
    authenticatedCount: number;
    channels: Array<{
      type: string;
      connected: boolean;
      authenticated: boolean;
      lastActivity?: string;
      lastSuccessfulPoll?: string;
      error?: string;
      info?: Record<string, unknown>;
    }>;
  };
  hermes: {
    officialPlatformCount: number;
    locallyCoveredCount: number;
    configuredPlatformCount: number;
    runtimePlatformCount: number;
    missingPlatformCount: number;
    configuredPlatformNames: string[];
    runtimePlatformNames: string[];
    promptToolPlatformNames: string[];
    missingPlatformNames: string[];
    nextConfigPlatformNames: string[];
    platforms: Array<{
      platform: string;
      officialSurface: string;
      localSurface: 'channel' | 'prompt-tool' | 'generic-channel' | 'missing';
      channelTypes: string[];
      configured: boolean;
      runtimeRegistered: boolean;
      status: 'available' | 'configured' | 'runtime' | 'missing';
      notes: string[];
    }>;
  };
  recommendations: string[];
}

export interface StartConfiguredChannelsResult {
  /** Channel types successfully connected with the inbound handler wired. */
  registered: string[];
  /** Channel types present in config but disabled (`enabled: false`). */
  skipped: string[];
  /** Channel types that failed to start, with the error message. */
  failed: Array<{ type: string; error: string }>;
  /** Duplicate config entries collapsed by type; the last declaration wins. */
  deduplicated: string[];
  /** True when no config file/entries were found at all. */
  noConfig: boolean;
}

/**
 * Start every enabled channel from config and wire the inbound AI receiver loop
 * (`registerAIMessageHandler`). Shared by `buddy channels start` (CLI) and the
 * `buddy server` startup intake (GAP-7), so inbound two-way messaging works
 * without a separately-started `buddy channels` process.
 *
 * Per-channel enablement comes from `ChannelConfigEntry.enabled`; inbound auth
 * is the DM-pairing gate inside `registerAIMessageHandler`. Never throws on a
 * single channel failure — it collects the outcome per channel.
 */
export async function startConfiguredChannels(
  configPath?: string,
  onlyType?: string,
  onlyInstance?: string,
): Promise<StartConfiguredChannelsResult> {
  const { getChannelManager } = await import('../../channels/index.js');
  const manager = getChannelManager();
  await registerAIMessageHandler(manager);

  const result: StartConfiguredChannelsResult = {
    registered: [],
    skipped: [],
    failed: [],
    deduplicated: [],
    noConfig: false,
  };
  const config = loadChannelConfig(configPath);
  if (!config || config.channels.length === 0) {
    result.noConfig = true;
    return result;
  }

  const normalizedInstance = onlyInstance?.trim().toLowerCase();
  const selected = config.channels.filter((entry) => {
    if (onlyType && entry.type !== onlyType) return false;
    if (!normalizedInstance) return true;
    const configuredName =
      typeof entry.options?.name === 'string'
        ? entry.options.name.trim().toLowerCase()
        : '';
    return normalizedInstance === 'default'
      ? configuredName.length === 0
      : configuredName === normalizedInstance;
  });
  if (selected.length === 0) {
    result.noConfig = true;
    return result;
  }
  const lastByType = new Map<string, (typeof selected)[number]>();
  const counts = new Map<string, number>();
  for (const entry of selected) {
    lastByType.set(entry.type, entry);
    counts.set(entry.type, (counts.get(entry.type) ?? 0) + 1);
  }
  result.deduplicated = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([type]) => type);

  for (const chConfig of lastByType.values()) {
    if (!chConfig.enabled) {
      result.skipped.push(chConfig.type);
      continue;
    }
    try {
      // A repeated admin start or a duplicate config must never leave an old
      // poller/socket alive behind the manager's type-keyed replacement.
      const channelType = chConfig.type as import('../../channels/index.js').ChannelType;
      const existing = manager.getChannel(channelType);
      if (existing) {
        await existing.disconnect();
        manager.unregisterChannel(channelType);
      }
      const releaseLease = process.env.CODEBUDDY_INBOUND_AUTONOMY === 'true' && chConfig.token
        ? (await import('../../channels/inbound-poller-lease.js')).acquireInboundPollerLease(chConfig.type, chConfig.token)
        : undefined;
      let channel: BaseChannel | null;
      try { channel = await instantiateChannel(chConfig); }
      catch (error) { releaseLease?.(); throw error; }
      if (!channel) releaseLease?.();
      if (channel && releaseLease) {
        const disconnect = channel.disconnect.bind(channel);
        channel.disconnect = async () => {
          await disconnect();
          releaseLease(); // A failed disconnect still owns its poller.
        };
      }
      if (channel) {
        manager.registerChannel(channel);
        try {
          await channel.connect();
        } catch (connectErr) {
          manager.unregisterChannel(channelType);
          await channel.disconnect();
          throw connectErr;
        }
        result.registered.push(chConfig.type);
      }
    } catch (err) {
      result.failed.push({ type: chConfig.type, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (onlyType && result.registered.length === 0 && result.skipped.length === 0 && result.failed.length === 0) {
    result.noConfig = true;
  }
  return result;
}

function getChannelConfigPaths(configPath?: string): string[] {
  const envConfigPath = process.env.CODEBUDDY_CHANNEL_CONFIG?.trim();
  const home = process.env.HOME || process.env.USERPROFILE || '';
  return configPath
    ? [configPath]
    : envConfigPath
      ? [envConfigPath]
    : [
        path.join(process.cwd(), '.codebuddy', 'channels.json'),
        path.join(home, '.codebuddy', 'channels.json'),
        path.join(process.cwd(), '.codebuddy', 'settings.json'),
        path.join(home, '.codebuddy', 'settings.json'),
      ];
}

function mapSettingsChannelEntry(key: string, value: unknown): ChannelConfigEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const type = typeof entry.type === 'string' && entry.type.trim() ? entry.type.trim() : key;
  const options: Record<string, unknown> = {
    ...(entry.options && typeof entry.options === 'object' && !Array.isArray(entry.options)
      ? (entry.options as Record<string, unknown>)
      : {}),
  };
  if (Array.isArray(entry.adminUsers)) options.adminUsers = entry.adminUsers;
  const mapped: ChannelConfigEntry = {
    type,
    enabled: entry.enabled !== false,
  };
  if (typeof entry.token === 'string') mapped.token = entry.token;
  if (typeof entry.webhookUrl === 'string') mapped.webhookUrl = entry.webhookUrl;
  if (Array.isArray(entry.allowedUsers)) {
    mapped.allowedUsers = entry.allowedUsers.filter((item): item is string => typeof item === 'string');
  }
  if (Array.isArray(entry.allowedChannels)) {
    mapped.allowedChannels = entry.allowedChannels.filter((item): item is string => typeof item === 'string');
  }
  if (Object.keys(options).length > 0) mapped.options = options;
  return mapped;
}

function asChannelConfig(raw: unknown): ChannelsConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const channelsField = (raw as { channels?: unknown }).channels;
  if (Array.isArray(channelsField)) {
    return { channels: channelsField as ChannelConfigEntry[] };
  }
  if (channelsField && typeof channelsField === 'object') {
    const channels = Object.entries(channelsField as Record<string, unknown>)
      .map(([key, value]) => mapSettingsChannelEntry(key, value))
      .filter((entry): entry is ChannelConfigEntry => entry !== null);
    if (channels.length === 0) return null;
    return { channels };
  }
  return null;
}

function applyEnvChannelTokens(config: ChannelsConfig): ChannelsConfig {
  const telegramToken = channelEnvToken('telegram');
  if (!telegramToken) return config;
  const existing = config.channels.find((channel) => channel.type === 'telegram');
  if (existing) {
    if (!existing.token) existing.token = telegramToken;
    return config;
  }
  return {
    channels: [...config.channels, { type: 'telegram', enabled: true, token: telegramToken }],
  };
}

export function loadChannelConfigWithPath(configPath?: string): { config: ChannelsConfig; path: string } | null {
  for (const p of getChannelConfigPaths(configPath)) {
    try {
      if (fs.existsSync(p)) {
        const content = fs.readFileSync(p, 'utf-8');
        const parsed = asChannelConfig(JSON.parse(content));
        if (!parsed) continue;
        return { config: applyEnvChannelTokens(parsed), path: p };
      }
    } catch (err) {
      logger.debug(`Failed to load channel config from ${p}`, { error: err instanceof Error ? err.message : String(err) });
    }
  }
  const fromEnv = applyEnvChannelTokens({ channels: [] });
  if (fromEnv.channels.length > 0) {
    return { config: fromEnv, path: 'env:TELEGRAM_BOT_TOKEN' };
  }
  return null;
}

export function loadChannelConfig(configPath?: string): ChannelsConfig | null {
  return loadChannelConfigWithPath(configPath)?.config ?? null;
}

function summarizeConfig(config: ChannelsConfig | null): ChannelStatusReport['config'] {
  const channels = (config?.channels ?? []).map((channel) => ({
    type: channel.type,
    enabled: channel.enabled,
    hasToken: Boolean(channel.token),
    hasWebhookUrl: Boolean(channel.webhookUrl),
    allowedUsersCount: channel.allowedUsers?.length ?? 0,
    allowedChannelsCount: channel.allowedChannels?.length ?? 0,
    optionKeys: Object.keys(channel.options ?? {}).sort(),
  }));
  return {
    configuredCount: channels.length,
    enabledCount: channels.filter((channel) => channel.enabled).length,
    disabledCount: channels.filter((channel) => !channel.enabled).length,
    channels,
  };
}

const HERMES_OFFICIAL_MESSAGING_PLATFORMS: Array<{
  channelTypes?: string[];
  localSurface: 'channel' | 'prompt-tool' | 'generic-channel' | 'missing';
  notes?: string[];
  officialSurface: string;
  platform: string;
}> = [
  { platform: 'Telegram', officialSurface: 'Telegram gateway', localSurface: 'channel', channelTypes: ['telegram'] },
  { platform: 'Discord', officialSurface: 'Discord gateway', localSurface: 'channel', channelTypes: ['discord'] },
  { platform: 'Slack', officialSurface: 'Slack gateway', localSurface: 'channel', channelTypes: ['slack'] },
  { platform: 'WhatsApp', officialSurface: 'WhatsApp gateway', localSurface: 'channel', channelTypes: ['whatsapp'] },
  { platform: 'Signal', officialSurface: 'Signal gateway', localSurface: 'channel', channelTypes: ['signal'] },
  { platform: 'SMS', officialSurface: 'SMS gateway', localSurface: 'channel', channelTypes: ['twilio-voice'], notes: ['Mapped through Twilio voice/SMS-style channel primitives.'] },
  { platform: 'Email', officialSurface: 'Email gateway', localSurface: 'prompt-tool', channelTypes: ['gmail'], notes: ['Available through Gmail/email tool surfaces rather than a long-lived channel process.'] },
  { platform: 'Home Assistant', officialSurface: 'Home Assistant messaging/control gateway', localSurface: 'prompt-tool', notes: ['Available through exact ha_* prompt tools, not a messaging channel.'] },
  { platform: 'Mattermost', officialSurface: 'Mattermost gateway', localSurface: 'channel', channelTypes: ['mattermost'] },
  { platform: 'Matrix', officialSurface: 'Matrix gateway', localSurface: 'channel', channelTypes: ['matrix'] },
  { platform: 'DingTalk', officialSurface: 'DingTalk gateway', localSurface: 'channel', channelTypes: ['dingtalk'] },
  { platform: 'Feishu', officialSurface: 'Feishu/Lark gateway', localSurface: 'channel', channelTypes: ['feishu'] },
  { platform: 'WeCom', officialSurface: 'WeCom gateway', localSurface: 'channel', channelTypes: ['wecom'] },
  { platform: 'Weixin', officialSurface: 'Weixin gateway', localSurface: 'channel', channelTypes: ['weixin'] },
  { platform: 'BlueBubbles', officialSurface: 'BlueBubbles/iMessage gateway', localSurface: 'channel', channelTypes: ['imessage'] },
  { platform: 'QQ', officialSurface: 'QQ gateway', localSurface: 'channel', channelTypes: ['qq'], notes: ['Mapped through a OneBot v11-compatible QQ HTTP gateway.'] },
  { platform: 'Yuanbao', officialSurface: 'Yuanbao gateway', localSurface: 'prompt-tool', notes: ['Available through exact Yuanbao prompt tools for group info, DM, and stickers.'] },
  { platform: 'Teams', officialSurface: 'Microsoft Teams gateway', localSurface: 'channel', channelTypes: ['teams'] },
  { platform: 'LINE', officialSurface: 'LINE gateway', localSurface: 'channel', channelTypes: ['line'] },
  { platform: 'ntfy', officialSurface: 'ntfy gateway', localSurface: 'channel', channelTypes: ['ntfy'] },
  { platform: 'Open WebUI', officialSurface: 'Open WebUI gateway', localSurface: 'generic-channel', channelTypes: ['webchat', 'web'], notes: ['Mapped through webchat/web channel surfaces rather than an exact Open WebUI gateway.'] },
];

function buildHermesPlatformCoverage(
  config: ChannelStatusReport['config'],
  runtimeChannels: ChannelStatusReport['runtime']['channels'],
): ChannelStatusReport['hermes'] {
  const configuredTypes = new Set(config.channels.map((channel) => channel.type));
  const runtimeTypes = new Set(runtimeChannels.map((channel) => channel.type));
  const platforms = HERMES_OFFICIAL_MESSAGING_PLATFORMS.map((platform) => {
    const channelTypes = platform.channelTypes ?? [];
    const configured = channelTypes.some((type) => configuredTypes.has(type));
    const runtimeRegistered = channelTypes.some((type) => runtimeTypes.has(type));
    const locallyCovered = platform.localSurface !== 'missing';
    const status: ChannelStatusReport['hermes']['platforms'][number]['status'] = runtimeRegistered
      ? 'runtime'
      : configured
        ? 'configured'
        : locallyCovered
          ? 'available'
          : 'missing';

    return {
      platform: platform.platform,
      officialSurface: platform.officialSurface,
      localSurface: platform.localSurface,
      channelTypes,
      configured,
      runtimeRegistered,
      status,
      notes: platform.notes ?? [],
    };
  });

  return {
    officialPlatformCount: platforms.length,
    locallyCoveredCount: platforms.filter((platform) => platform.localSurface !== 'missing').length,
    configuredPlatformCount: platforms.filter((platform) => platform.configured).length,
    runtimePlatformCount: platforms.filter((platform) => platform.runtimeRegistered).length,
    missingPlatformCount: platforms.filter((platform) => platform.localSurface === 'missing').length,
    configuredPlatformNames: platforms.filter((platform) => platform.configured).map((platform) => platform.platform),
    runtimePlatformNames: platforms.filter((platform) => platform.runtimeRegistered).map((platform) => platform.platform),
    promptToolPlatformNames: platforms.filter((platform) => platform.localSurface === 'prompt-tool').map((platform) => platform.platform),
    missingPlatformNames: platforms.filter((platform) => platform.localSurface === 'missing').map((platform) => platform.platform),
    nextConfigPlatformNames: platforms
      .filter((platform) =>
        platform.localSurface !== 'missing' &&
        platform.localSurface !== 'prompt-tool' &&
        !platform.configured &&
        !platform.runtimeRegistered)
      .map((platform) => platform.platform),
    platforms,
  };
}

export function buildChannelStatusReport(
  allStatus: Record<string, import('../../channels/index.js').ChannelStatus>,
  configPath?: string,
  generatedAt: string = new Date().toISOString(),
): ChannelStatusReport {
  const loadedConfig = loadChannelConfigWithPath(configPath);
  const config = summarizeConfig(loadedConfig?.config ?? null);
  const runtimeChannels = Object.values(allStatus)
    .map((status) => ({
      type: status.type,
      connected: status.connected,
      authenticated: status.authenticated,
      ...(status.lastActivity ? { lastActivity: status.lastActivity.toISOString() } : {}),
      ...(status.lastSuccessfulPoll
        ? { lastSuccessfulPoll: status.lastSuccessfulPoll.toISOString() }
        : {}),
      ...(status.error ? { error: status.error } : {}),
      ...(status.info ? { info: status.info } : {}),
    }))
    .sort((a, b) => a.type.localeCompare(b.type));
  const registeredTypes = new Set(runtimeChannels.map((status) => String(status.type)));
  const enabledButNotRegistered = config.channels
    .filter((channel) => channel.enabled && !registeredTypes.has(channel.type))
    .map((channel) => channel.type);

  const recommendations: string[] = [];
  if (config.configuredCount === 0) {
    recommendations.push('Create .codebuddy/channels.json or pass --config to configure remote channels.');
  }
  if (enabledButNotRegistered.length > 0) {
    recommendations.push(`Configured but not registered: ${enabledButNotRegistered.join(', ')}. Run buddy channels start.`);
  }
  if (runtimeChannels.length === 0) {
    recommendations.push('No runtime channels are registered in this process.');
  }
  if (runtimeChannels.some((status) => status.error)) {
    recommendations.push('At least one registered channel reports an error; inspect runtime.channels[].error.');
  }
  const reportConfig = {
    ...(loadedConfig ? { path: loadedConfig.path } : {}),
    ...config,
  };

  return {
    kind: 'codebuddy_channel_status',
    schemaVersion: 1,
    generatedAt,
    config: reportConfig,
    runtime: {
      registeredCount: runtimeChannels.length,
      connectedCount: runtimeChannels.filter((status) => status.connected).length,
      authenticatedCount: runtimeChannels.filter((status) => status.authenticated).length,
      channels: runtimeChannels,
    },
    hermes: buildHermesPlatformCoverage(reportConfig, runtimeChannels),
    recommendations,
  };
}

export async function handleChannels(action: string, options: ChannelOptions): Promise<void> {
  const { getChannelManager } = await import('../../channels/index.js');
  const manager = getChannelManager();

  switch (action) {
    case 'list': {
      const channels = manager.getAllChannels();
      if (channels.length === 0) {
        console.log('No channels registered.');
        console.log('\nTo configure channels, create .codebuddy/channels.json with:');
        console.log(JSON.stringify({
          channels: [{ type: 'telegram', enabled: true, token: 'BOT_TOKEN' }],
        }, null, 2));
      } else {
        console.log('Registered channels:\n');
        for (const ch of channels) {
          const status = ch.getStatus();
          const icon = status.connected ? '[ON]' : '[OFF]';
          console.log(`  ${icon} ${status.type} — ${status.connected ? 'connected' : 'disconnected'}`);
        }
      }
      break;
    }

    case 'status': {
      const allStatus = manager.getStatus();
      if (options.json) {
        console.log(JSON.stringify(buildChannelStatusReport(allStatus, options.config), null, 2));
        break;
      }
      console.log('Channel Status:\n');
      for (const [type, status] of Object.entries(allStatus)) {
        const pollStatus = type === 'telegram'
          ? `, last successful poll: ${status.lastSuccessfulPoll?.toISOString() ?? 'never'}`
          : '';
        console.log(`  ${type}: ${status.connected ? 'connected' : 'disconnected'}${pollStatus}${status.error ? ` (error: ${status.error})` : ''}`);
      }
      if (Object.keys(allStatus).length === 0) {
        console.log('  No channels registered.');
      }
      break;
    }

    case 'start': {
      // Register AI message handler so incoming messages get responses
      await registerAIMessageHandler(manager);

      const channelType = options.type;
      if (!channelType) {
        // Start all configured channels (shared with `buddy server` intake)
        const result = await startConfiguredChannels(options.config, undefined, options.instance);
        if (result.noConfig) {
          console.log('No channel configuration found. Create .codebuddy/channels.json or use --config.');
          return;
        }
        for (const t of result.registered) {
          console.log(`[OK] ${t} channel started`);
        }
        for (const t of result.deduplicated) {
          console.log(`[SKIP] duplicate ${t} config collapsed (last declaration used)`);
        }
        for (const f of result.failed) {
          console.log(`[FAIL] ${f.type}: ${f.error}`);
        }
        if (result.failed.length > 0 && result.registered.length === 0) {
          process.exitCode = 1;
        }
      } else {
        const result = await startConfiguredChannels(
          options.config,
          channelType,
          options.instance,
        );
        if (result.noConfig) {
          console.log(`No configuration found for channel type: ${channelType}`);
          process.exitCode = 1;
          return;
        }
        for (const t of result.registered) {
          console.log(`[OK] ${t} channel started`);
        }
        for (const t of result.deduplicated) {
          console.log(`[SKIP] duplicate ${t} config collapsed (last declaration used)`);
        }
        for (const t of result.skipped) {
          console.log(`[SKIP] ${t} channel disabled`);
        }
        for (const f of result.failed) {
          console.log(`[FAIL] ${f.type}: ${f.error}`);
        }
        if (result.failed.length > 0 && result.registered.length === 0) {
          process.exitCode = 1;
        }
      }
      break;
    }

    case 'pairing': {
      const { getDMPairing } = await import('../../channels/dm-pairing.js');
      const pairing = getDMPairing();
      const stats = pairing.getStats();
      console.log(`DM pairing: ${stats.enabled ? 'on' : 'off'} (DM_PAIRING_ENABLED, default on)`);
      console.log(`Approved senders: ${stats.totalApproved}`);
      const pending = pairing.listPending();
      if (pending.length === 0) {
        console.log('No pending pairing codes. An unknown DM generates a one-time code logged server-side only.');
        break;
      }
      console.log(`Pending one-time codes (${pending.length}):`);
      for (const request of pending) {
        console.log(
          `  [${request.channelType}] sender=${request.senderId} code=${request.code} expires=${request.expiresAt.toISOString()}`,
        );
      }
      break;
    }

    case 'stop': {
      const channelType = options.type;
      if (channelType) {
        const channel = manager.getChannel(channelType as import('../../channels/index.js').ChannelType);
        if (channel) {
          await channel.disconnect();
          manager.unregisterChannel(channelType as import('../../channels/index.js').ChannelType);
          console.log(`${channelType} channel stopped`);
        } else {
          console.log(`Channel ${channelType} not found`);
        }
      } else {
        await manager.disconnectAll();
        console.log('All channels stopped');
      }
      break;
    }

    default:
      console.log(`Usage: buddy channels [start|stop|status|list|pairing] [--type <type>] [--instance <name|default>] [--config <path>]`);
  }
}

let aiHandlerRegistered = false;
let inboundControls: InboundControlRegistry | undefined;
let inboundStopping = false;
let inboundAIHandler: ((message: InboundMessage, channel: BaseChannel) => Promise<void>) | undefined;
let authenticatedRobotMessages: WeakSet<InboundMessage> | undefined;

/**
 * Operator-configured INTERNAL ingress; no public bot adapter is opened.
 * The guard authenticates the envelope and reserves durable credit before
 * reaching the normal pairing/route/confirmation path. The destination is
 * fixed by the operator, never taken from the prompt.
 */
export function createAuthenticatedInboundRobotIntake(options: {
  guard: InboundRobotGuard;
  channel: BaseChannel;
  conversationId: string;
}) {
  return async (envelope: unknown) => options.guard.dispatch(envelope, async (event) => {
    if (event.conversation !== options.conversationId) throw new Error('Robot conversation destination mismatch');
    if (!inboundAIHandler) throw new Error('Inbound AI handler is not registered');
    const message: InboundMessage = {
      id: event.eventId,
      channel: { id: options.conversationId, type: options.channel.type, botId: event.to },
      sender: { id: event.from, isBot: true },
      content: event.body, contentType: 'text', timestamp: new Date(),
      sessionKey: `internal-robot:${event.to}:${options.conversationId}`,
    };
    authenticatedRobotMessages ??= new WeakSet();
    authenticatedRobotMessages.add(message);
    try { await inboundAIHandler(message, options.channel); }
    finally { authenticatedRobotMessages?.delete(message); }
  });
}
const LISA_SELFIE_CONTINUATION_TTL_MS = 15 * 60_000;
const recentLisaSelfieSessions = new Map<
  string,
  { at: number; mood: import('../../companion/lisa-selfie.js').LisaSelfieMood; contentTier: import('../../companion/lisa-selfie.js').LisaContentTier }
>();

/** Stop admission, cancel active generations and settle their local cleanup. */
export async function stopInboundChannelTurns(): Promise<void> {
  inboundStopping = true;
  inboundControls?.clear();
  await Promise.allSettled([...channelTurnTails.values()]);
  for (const key of channelAgentCache.keys()) evictChannelAgent(key, true);
}

/** Reset the one-shot registration guard. Test-only — never call in production. */
export function __resetChannelAIHandlerForTests(): void {
  aiHandlerRegistered = false;
  inboundStopping = false;
  inboundControls?.clear();
  inboundControls = undefined;
  inboundAIHandler = undefined;
  authenticatedRobotMessages = undefined;
  for (const key of channelAgentCache.keys()) {
    evictChannelAgent(key, true);
  }
  channelTurnTails.clear();
  channelTurnControllers.clear();
  channelTurnEpochs.clear();
  channelBotPersonas.clear();
  companionChannelHistories.clear();
  companionChannelActivityAt.clear();
  recentLisaSelfieSessions.clear();
  beforeMessagingResetStepForTests.clear();
  __resetSessionModelOverridesForTests();
}

/**
 * Register a message handler that processes incoming messages through the AI agent.
 *
 * This is the inbound receiver loop (GAP-7): pairing gate → route resolution →
 * agent instantiation → session resume → `processUserMessage` → reply. It is the
 * single source of truth for inbound handling, shared by the CLI (`buddy
 * channels start`) and the embedded server intake.
 */
/**
 * One agent per chat session (keyed by sessionKey), reused across messages so
 * the in-memory conversation history carries over — this is what makes a
 * channel conversation feel continuous. Bounded by idle-TTL + max size so a
 * long-lived daemon doesn't leak agents.
 */
interface CachedChannelAgent {
  agent: import('../../agent/codebuddy-agent.js').CodeBuddyAgent;
  lastUsed: number;
  /** Provider credential/endpoint identity; model-only switches can reuse the agent. */
  runtimeIdentity: string;
}
const channelAgentCache = new Map<string, CachedChannelAgent>();
const channelTurnTails = new Map<string, Promise<void>>();
const channelTurnControllers = new Map<string, AbortController>();
const channelTurnEpochs = new Map<string, number>();
class ChannelTurnCancelledError extends Error {}
const companionChannelHistories = new Map<string, ConversationTurn[]>();
/** Epoch ms of the latest local-map turn. Selfie-only chats have no other clock. */
const companionChannelActivityAt = new Map<string, number>();

/** Test-only view of the handler-local companion history. */
export function __companionChannelHistoriesForTests(): ReadonlyMap<string, ConversationTurn[]> {
  return companionChannelHistories;
}

/** Test-only: backdate the local map so an idle reset can be decided without waiting. */
export function __ageLocalCompanionHistoryForTests(sessionKey: string, at: number): boolean {
  if (!companionChannelHistories.has(sessionKey) || !Number.isFinite(at)) return false;
  companionChannelActivityAt.set(sessionKey, at);
  return true;
}

/** Test-only: backdate a cached agent so an idle reset can be decided without waiting. */
export function __ageChannelAgentForTests(sessionKey: string, lastUsed: number): boolean {
  const cached = channelAgentCache.get(sessionKey);
  if (!cached) return false;
  cached.lastUsed = lastUsed;
  return true;
}

/**
 * Test-only. Puts an object with the agent's history reader in the cache, so a
 * reset archives what a cached agent holds. Production code never calls this.
 */
export function __seedChannelAgentForTests(
  sessionKey: string,
  agent: Pick<import('../../agent/codebuddy-agent.js').CodeBuddyAgent, 'getChatHistory' | 'dispose'>,
  lastUsed: number,
): void {
  channelAgentCache.set(sessionKey, {
    agent: agent as import('../../agent/codebuddy-agent.js').CodeBuddyAgent,
    lastUsed,
    runtimeIdentity: 'test',
  });
}

/**
 * Test-only. Seeds the handler-local map so an idle reset can be required
 * without an agent. Production resets do not call this.
 */
export function __seedLocalCompanionHistoryForTests(sessionKey: string, content: string, at: number): void {
  companionChannelHistories.set(sessionKey, [{ role: 'user', content }]);
  companionChannelActivityAt.set(sessionKey, at);
}

/**
 * Points of a messaging reset where a test may act. `erase` is the start of
 * the erase callback; every other step is followed by a fresh read of the
 * reset policy, then by the write or erase it names. `session-save` runs
 * inside the session lock, before the file is read again and emptied.
 */
export type MessagingResetStep =
  | 'archive'
  | 'erase'
  | 'companion-clear'
  | 'companion-rename'
  | 'session-save'
  | 'index-purge'
  | 'session-rename'
  | 'memory-evict';

const beforeMessagingResetStepForTests = new Map<MessagingResetStep, () => void>();

/** Test-only. Runs once, at the given step, then clears itself. */
export function __beforeMessagingResetStepForTests(step: MessagingResetStep, hook?: () => void): void {
  if (hook) beforeMessagingResetStepForTests.set(step, hook);
  else beforeMessagingResetStepForTests.delete(step);
}

/** Test-only. Runs once, at the start of the erase callback, then clears itself. */
export function __beforeMessagingResetEraseForTests(hook?: () => void): void {
  __beforeMessagingResetStepForTests('erase', hook);
}

function runMessagingResetStepHookForTests(step: MessagingResetStep): void {
  const hook = beforeMessagingResetStepForTests.get(step);
  beforeMessagingResetStepForTests.delete(step);
  hook?.();
}

/** Test-only entry to the same reset the inbound receiver uses. */
export async function __resetInboundMessagingSessionForTests(sessionKey: string): Promise<void> {
  await maybeResetInboundMessagingSession(sessionKey);
}
const CHANNEL_AGENT_IDLE_MS = 2 * 60 * 60 * 1000; // evict after 2h idle
const CHANNEL_AGENT_MAX = 50;
const MIN_CHANNEL_TURN_TIMEOUT_MS = 1_000;
const MAX_CHANNEL_TURN_TIMEOUT_MS = 15 * 60 * 1000;
const CHANNEL_TURN_TIMEOUT_CLEANUP_MS = 10_000;

type ChannelTurnPhase =
  | 'starting'
  | 'continuity'
  | 'runtime'
  | 'grounding'
  | 'generation'
  | 'review'
  | 'delivery'
  | 'settlement'
  | 'persistence';

interface ChannelTurnControl {
  readonly signal: AbortSignal;
  phase(phase: ChannelTurnPhase): void;
  throwIfAborted(): void;
}

interface ChannelTurnDiagnostics {
  channelType: string;
  sessionHash?: string;
  messageHash?: string;
}

class ChannelTurnTimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    readonly phase: ChannelTurnPhase,
  ) {
    super(`channel turn timed out after ${timeoutMs}ms during ${phase}`);
    this.name = 'ChannelTurnTimeoutError';
  }
}

function channelTurnTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.CODEBUDDY_CHANNEL_TURN_TIMEOUT_MS);
  if (!Number.isFinite(configured) || configured <= 0) return DEFAULT_CHANNEL_TURN_TIMEOUT_MS;
  return Math.min(
    MAX_CHANNEL_TURN_TIMEOUT_MS,
    Math.max(MIN_CHANNEL_TURN_TIMEOUT_MS, Math.floor(configured)),
  );
}

function evictChannelAgent(sessionKey: string, discard = false): void {
  const cached = channelAgentCache.get(sessionKey);
  channelAgentCache.delete(sessionKey);
  try {
    if (discard) cached?.agent.dispose({ skipSessionLearning: true });
    else cached?.agent.dispose();
  } catch {
    // Eviction must remain best-effort; the cache reference is already gone.
  }
}

/**
 * One in-flight generative turn per conversation. Commands and remote approval
 * are handled before this queue, so an approval can still unblock a waiting
 * tool while assistant drafts cannot race into the next turn's history.
 */
async function serializeChannelTurn<T>(
  sessionKey: string,
  task: (control: ChannelTurnControl) => Promise<T>,
  lifecycle: {
    onStart?: () => void;
    onSettled?: () => void;
    onTimeout?: (error: ChannelTurnTimeoutError) => Promise<void>;
    diagnostics?: ChannelTurnDiagnostics;
    signal?: AbortSignal;
    onFailure?: (error: unknown) => void | Promise<void>;
  } = {},
): Promise<T> {
  const queuedAt = Date.now();
  const epoch = channelTurnEpochs.get(sessionKey);
  const previous = channelTurnTails.get(sessionKey) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(async () => {
    if (channelTurnEpochs.get(sessionKey) !== epoch) throw new ChannelTurnCancelledError();
    lifecycle.signal?.throwIfAborted();
    const startedAt = Date.now();
    const timeoutMs = channelTurnTimeoutMs();
    const controller = new AbortController();
    channelTurnControllers.set(sessionKey, controller);
    let cancel: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      if (lifecycle.signal) {
        cancel = () => {
          controller.abort(lifecycle.signal?.reason);
          reject(lifecycle.signal?.reason);
        };
        lifecycle.signal.addEventListener('abort', cancel, { once: true });
      }
    });
    let phase: ChannelTurnPhase = 'starting';
    let watchdogCount = 0;
    const diagnosticFields = {
      ...lifecycle.diagnostics,
      queueWaitMs: startedAt - queuedAt,
    };
    logger.info('Channel turn started', diagnosticFields);
    lifecycle.onStart?.();
    const watchdogIntervalMs = Math.min(30_000, Math.max(1_000, Math.floor(timeoutMs / 3)));
    const watchdog = setInterval(() => {
      watchdogCount++;
      logger.warn('Channel turn watchdog still active', {
        ...diagnosticFields,
        phase,
        elapsedMs: Date.now() - startedAt,
        watchdogCount,
      });
    }, watchdogIntervalMs);
    watchdog.unref?.();
    let timeout: NodeJS.Timeout | undefined;
    let timeoutCleanup: Promise<void> | undefined;
    const timeoutError = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        const error = new ChannelTurnTimeoutError(timeoutMs, phase);
        controller.abort(error);
        logger.error('Channel turn watchdog timed out', {
          ...diagnosticFields,
          phase,
          elapsedMs: Date.now() - startedAt,
          timeoutMs,
        });
        const cleanup = Promise.resolve(lifecycle.onTimeout?.(error))
          .catch((cleanupError: unknown) => {
            logger.warn('Channel turn timeout cleanup failed', {
              ...diagnosticFields,
              error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            });
          })
          .then(() => true);
        let cleanupTimer: NodeJS.Timeout | undefined;
        const cleanupDeadline = new Promise<boolean>((resolve) => {
          cleanupTimer = setTimeout(() => resolve(false), CHANNEL_TURN_TIMEOUT_CLEANUP_MS);
          cleanupTimer.unref?.();
        });
        timeoutCleanup = Promise.race([cleanup, cleanupDeadline]).then((completed) => {
          if (cleanupTimer) clearTimeout(cleanupTimer);
          if (!completed) {
            logger.warn('Channel turn timeout cleanup exceeded deadline', {
              ...diagnosticFields,
              cleanupTimeoutMs: CHANNEL_TURN_TIMEOUT_CLEANUP_MS,
            });
          }
        });
        void timeoutCleanup.finally(() => reject(error));
      }, timeoutMs);
      timeout.unref?.();
    });
    const control: ChannelTurnControl = {
      signal: controller.signal,
      phase(nextPhase) {
        phase = nextPhase;
        logger.info('Channel turn phase', {
          ...diagnosticFields,
          phase,
          elapsedMs: Date.now() - startedAt,
        });
      },
      throwIfAborted() {
        if (controller.signal.aborted) throw controller.signal.reason;
      },
    };
    try {
      const controlledTask = task(control).catch(async (error: unknown) => {
        if (!controller.signal.aborted) await lifecycle.onFailure?.(error);
        // Abort checks inside the task can observe the timeout immediately.
        // Keep the FIFO closed until timeout cleanup (including the visible
        // fail-soft reply) has completed.
        if (controller.signal.aborted && timeoutCleanup) await timeoutCleanup;
        throw controller.signal.aborted ? controller.signal.reason : error;
      });
      return await Promise.race([controlledTask, timeoutError, cancelled]);
    } finally {
      if (cancel) lifecycle.signal?.removeEventListener('abort', cancel);
      if (timeout) clearTimeout(timeout);
      clearInterval(watchdog);
      if (channelTurnControllers.get(sessionKey) === controller) channelTurnControllers.delete(sessionKey);
      lifecycle.onSettled?.();
      logger.info('Channel turn settled', {
        ...diagnosticFields,
        phase,
        elapsedMs: Date.now() - startedAt,
        timedOut: controller.signal.aborted,
      });
    }
  });
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  channelTurnTails.set(sessionKey, tail);
  try {
    return await run;
  } finally {
    if (channelTurnTails.get(sessionKey) === tail) channelTurnTails.delete(sessionKey);
  }
}

const CONVERSATIONAL_SLASH_VERBS = new Set([
  'analyse',
  'analyze',
  'cherche',
  'compare',
  'dis',
  'donne',
  'explique',
  'find',
  'montre',
  'raconte',
  'resume',
  'résume',
  'show',
  'tell',
]);

/** Telegram users sometimes prefix a natural request with `/` as if it were a prompt box. */
function normalizeConversationalSlashMessage<T extends {
  content: string;
  contentType?: string;
  isCommand?: boolean;
  commandName?: string;
  commandArgs?: string[];
}>(message: T): T {
  const match = message.content.trim().match(/^\/([^\s@]+)(?:@[^\s]+)?\s+([\s\S]+)$/u);
  const verb = match?.[1]?.toLocaleLowerCase('fr');
  if (!match || !verb || !CONVERSATIONAL_SLASH_VERBS.has(verb)) return message;
  return {
    ...message,
    content: `${match[1]} ${match[2]}`.trim(),
    contentType: 'text',
    isCommand: false,
    commandName: undefined,
    commandArgs: undefined,
  };
}

/** Keep long or queued channel turns visibly alive without sending chat noise. */
function startChannelTypingHeartbeat(
  channel: import('../../channels/index.js').BaseChannel,
  channelId: string,
): () => void {
  const typingChannel = channel as unknown as {
    sendTyping?: (targetId: string) => Promise<void>;
  };
  if (typeof typingChannel.sendTyping !== 'function') return () => undefined;

  let stopped = false;
  let inFlight = false;
  const reportFailure = (error: unknown): void => {
    logger.debug('Channel typing indicator unavailable', {
      channelType: channel.type,
      channelHash: hashForLog(channelId),
      errorType: error instanceof Error ? error.name : 'unknown',
    });
  };
  const ping = (): void => {
    if (stopped || inFlight) return;
    inFlight = true;
    void Promise.resolve()
      .then(() => typingChannel.sendTyping!(channelId))
      .catch(reportFailure)
      .finally(() => {
        inFlight = false;
      });
  };
  ping();
  // Telegram displays sendChatAction for about five seconds. Refresh slightly
  // before expiry while a turn waits in the per-session FIFO or runs the model.
  const timer = setInterval(ping, 4_000);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

function channelTypingLifecycle(
  channel: import('../../channels/index.js').BaseChannel,
  channelId: string,
): { onStart: () => void; onSettled: () => void } {
  let stopTyping = (): void => undefined;
  return {
    onStart: () => {
      stopTyping = startChannelTypingHeartbeat(channel, channelId);
    },
    onSettled: () => stopTyping(),
  };
}

function channelWaitNoticeLifecycle(
  channel: import('../../channels/index.js').BaseChannel,
  channelId: string,
  replyTo?: string,
  /** True when the person already sees a reply in progress (stream preview). */
  suppress?: () => boolean,
): { onStart: () => void; onSettled: () => void } {
  const delayMs = channelWaitNoticeMs();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  return {
    onStart: () => {
      if (delayMs <= 0) return;
      timer = setTimeout(() => {
        if (stopped || suppress?.()) return;
        void channel
          .send({
            channelId,
            content: companionWaitNoticeText(),
            ephemeral: true,
            ...(replyTo ? { replyTo } : {}),
          })
          .catch((error: unknown) => {
            logger.debug('Channel wait notice skipped', {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }, delayMs);
      timer.unref?.();
    },
    onSettled: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

function rememberCompanionChannelTurn(
  sessionKey: string,
  userText: string,
  assistantText: string,
): void {
  const previous = companionChannelHistories.get(sessionKey) ?? [];
  companionChannelHistories.set(
    sessionKey,
    [
      ...previous,
      { role: 'user' as const, content: userText },
      { role: 'assistant' as const, content: assistantText },
    ].slice(-20),
  );
  companionChannelActivityAt.set(sessionKey, Date.now());
}

function hashForLog(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

function isAgentFailureResponse(value: string): boolean {
  return /^Sorry, I encountered an error:/i.test(value.trim());
}

function channelHistoryTurn(
  entry: { type?: unknown; role?: unknown; content?: unknown },
): ConversationTurn | null {
  const role = entry.role ?? entry.type;
  if (role !== 'user' && role !== 'assistant') return null;
  if (typeof entry.content !== 'string') return null;
  const content = entry.content
    .replace(/<companion_turn>[\s\S]*?<\/companion_turn>\s*/g, '')
    .replace(/^Message de l'utilisateur\s*:\s*/i, '')
    .trim();
  return content ? { role, content } : null;
}

/**
 * Read the real Telegram/channel discussion before choosing the companion
 * model. Warm agents are authoritative; a cold daemon falls back to the same
 * persisted SessionStore used by restoreChannelSession().
 */
async function resolveChannelRoutingHistory(
  sessionKey: string,
  sharedHistory: ConversationTurn[],
): Promise<ConversationTurn[]> {
  if (sharedHistory.length > 0) return sharedHistory.slice(-12);
  const cached = channelAgentCache.get(sessionKey)?.agent;
  if (cached) {
    return cached
      .getChatHistory()
      .flatMap((entry) => {
        const turn = channelHistoryTurn(entry);
        return turn ? [turn] : [];
      })
      .slice(-12);
  }
  try {
    const { getSessionStore } = await import('../../persistence/session-store.js');
    const session = await getSessionStore().loadSession(sessionKey);
    return (session?.messages ?? [])
      .flatMap((entry) => {
        const turn = channelHistoryTurn(entry);
        return turn ? [turn] : [];
      })
      .slice(-12);
  } catch {
    return [];
  }
}

/**
 * Per-bot persona for multi-bot channels: each bot (keyed by its id) can run its
 * own model + appended system prompt. Registered at instantiateChannel time from
 * the channels.json `options`.
 */
interface ChannelBotPersona {
  name?: string;
  systemPrompt?: string;
  model?: string;
}
const channelBotPersonas = new Map<string, ChannelBotPersona>();
export function registerChannelBotPersona(botId: string, persona: ChannelBotPersona): void {
  if (botId) channelBotPersonas.set(botId, persona);
}

/** Reload a chat's prior history from the disk session store into a cold agent. */
async function restoreChannelSession(
  agent: import('../../agent/codebuddy-agent.js').CodeBuddyAgent,
  sessionKey: string,
): Promise<void> {
  try {
    const store = agent.getSessionStore();
    const session = await store.loadSession(sessionKey);
    if (!session?.messages?.length) return;
    const restorer = agent as unknown as AgentHistoryRestorer;
    restorer.historyManager.setChatHistory(store.convertMessagesToChatEntries(session.messages));
    restorer.historyManager.setMessages(
      session.messages
        .filter((m) => m.type === 'user' || m.type === 'assistant')
        .map((m) => ({
          role: m.type === 'user' ? ('user' as const) : ('assistant' as const),
          content: m.content,
        })),
    );
  } catch (err) {
    logger.warn(`channel session restore failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Persist the agent's current conversation to disk so it survives restarts/eviction. */
async function persistChannelSession(
  agent: import('../../agent/codebuddy-agent.js').CodeBuddyAgent,
  sessionKey: string,
): Promise<void> {
  try {
    const store = agent.getSessionStore();
    const messages = agent
      .getChatHistory()
      .filter((e) => e.type === 'user' || e.type === 'assistant' || e.type === 'tool_result')
      .map((e) => ({
        type: e.type as 'user' | 'assistant' | 'tool_result',
        content: String(e.content ?? ''),
        timestamp: (e.timestamp instanceof Date ? e.timestamp : new Date()).toISOString(),
      }));
    const existing = await store.loadSession(sessionKey);
    await store.saveSession({
      id: sessionKey,
      name: existing?.name || `Channel ${sessionKey}`,
      model: existing?.model || 'channel',
      createdAt: existing?.createdAt || new Date(),
      lastAccessedAt: new Date(),
      messages,
      workingDirectory: existing?.workingDirectory || process.cwd(),
    });
  } catch (err) {
    logger.warn(`channel session persist failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function getOrCreateChannelAgent(
  sessionKey: string,
  resolved: { apiKey: string; baseUrl: string; model: string; egress?: ModelEgress },
  agentConfig: { model?: string; systemPrompt?: string; maxToolRounds?: number },
  botId?: string,
  routeModel?: string,
  companionRoute?: CompanionRuntimeRoute,
  signal?: AbortSignal,
): Promise<{
  agent: import('../../agent/codebuddy-agent.js').CodeBuddyAgent;
  effectiveRuntime: { apiKey: string; baseUrl: string; model: string; egress: ModelEgress };
}> {
  signal?.throwIfAborted();
  const now = Date.now();
  // Evict idle agents first.
  for (const [key, cached] of channelAgentCache) {
    if (now - cached.lastUsed > CHANNEL_AGENT_IDLE_MS) evictChannelAgent(key);
  }
  // Per-bot persona (multi-bot): a bot may define its own model + system prompt.
  const persona = botId ? channelBotPersonas.get(botId) : undefined;
  // Hermes-style tiers, finest scope first: /model session override > matched
  // route > bot persona > merged route default (includes the router-wide
  // defaultAgent fallback — kept below persona) > provider default.
  const { model, source } = resolveChannelModel({
    sessionOverride: getSessionModelOverride(sessionKey),
    routeModel,
    personaModel: persona?.model,
    companionModel: companionRoute?.model,
    routeDefaultModel: agentConfig.model,
    globalModel: resolved.model,
  });
  const runtimeResolved =
    source === 'companion-profile' && companionRoute
      ? {
          apiKey: companionRoute.apiKey,
          baseUrl: companionRoute.baseURL,
          model: companionRoute.model,
          egress: companionRoute.egress,
        }
      : resolved;
  const runtimeIdentity = createHash('sha256')
    .update(`${runtimeResolved.apiKey}:${runtimeResolved.baseUrl}`)
    .digest('hex')
    .slice(0, 16);
  const hit = channelAgentCache.get(sessionKey);
  if (hit && hit.runtimeIdentity === runtimeIdentity) {
    hit.lastUsed = now;
    // Reconcile a changed override on the cached agent (no eviction — the
    // in-memory conversation history is what makes the chat feel continuous).
    if (hit.agent.getCurrentModel() !== model) hit.agent.setModel(model);
    return {
      agent: hit.agent,
      effectiveRuntime: { ...runtimeResolved, model, egress: runtimeResolved.egress ?? 'cloud' },
    };
  }
  // A provider/endpoint change cannot be applied through setModel(). Recreate
  // the agent, then restore its persisted transcript below.
  if (hit) evictChannelAgent(sessionKey);
  // Opt-in Code Explorer nudge (set CODE_EXPLORER_BIN): some models won't reach
  // for the code-graph MCP tools on their own and just say "I can't" — tell them
  // plainly that they can, and give the CLI fallback. No-op when the env is unset.
  const ceBin = process.env.CODE_EXPLORER_BIN;
  const codeExplorerHint = ceBin
    ? `CODE EXPLORER is available for the user's indexed code repositories. For ANY question about repos, code structure, blast-radius/impact, dependencies, dead code, cycles, or code search, you MUST use it — call the \`mcp__code-explorer__*\` tools (list_repos, query, context, impact, find_cycles, hotspots, search_code), or if a tool call isn't available run the CLI via bash: \`${ceBin} <subcommand>\` (e.g. \`${ceBin} list\`, \`${ceBin} query "text"\`, \`${ceBin} impact <symbol>\`). Never reply that you cannot list repositories or analyze code — you can, through Code Explorer.`
    : undefined;
  // Python tasks: the system Python is PEP 668-locked (no global pip). Steer the
  // agent to uv (installed) for ephemeral envs, and to save images to an absolute
  // path it names — the handler then delivers that file to the chat as a photo.
  const pythonHint =
    'ACTING vs SHOWING: when the user asks you to draw, plot, generate, create, compute or build something, you MUST actually DO it by running tools/code now — do NOT just print the code or instructions and stop. Execute it and deliver the real artifact. ' +
    'For Python work needing packages (plotting, data, etc.): do NOT use `pip`/`pip3 install` (system Python is PEP 668-locked). Use `uv` — e.g. write the script to a file then run `uv run --with matplotlib --with pandas --with numpy python /tmp/plot.py` (matplotlib must use the Agg backend). When you produce a chart/image, SAVE it to an absolute path like `/tmp/<name>.png` and state that exact path in your reply — it is then sent to the user automatically as a photo.';
  // System prompts APPEND (constructor arg 8, wrapped in <runtime_persona>) —
  // never the full-replace arg 9, which would drop the tool-calling base prompt
  // and break tools on the channel path. Persona (bot identity) first, then the
  // matched route's prompt (conversation instruction — more specific, later =
  // higher salience). Both are complementary, not competing.
  const channelSystemPromptAppend =
    [persona?.systemPrompt, agentConfig.systemPrompt, codeExplorerHint, pythonHint].filter(Boolean).join('\n\n') ||
    undefined;
  const { CodeBuddyAgent } = await import('../../agent/codebuddy-agent.js');
  const agent = new CodeBuddyAgent(
    runtimeResolved.apiKey || 'local',
    runtimeResolved.baseUrl,
    model,
    agentConfig.maxToolRounds ?? 6, // bounded (vs the 50-round default)
    true, // useRAGToolSelection — relevant tools on demand, not all ~194
    process.env.CODEBUDDY_CHANNEL_PROMPT_ID || 'auto', // minimal/adaptive prompt, not the 73KB legacy
    process.cwd(),
    channelSystemPromptAppend, // systemPromptAppend — persona + (opt-in) Code Explorer nudge
  );
  agent.setRecoverySessionId?.(sessionKey);
  // Scope per-bot state (memory/lessons) to this bot so bots don't share facts.
  agent.setChannelBotId(botId);
  // Persistence: reload prior conversation from disk on a cold agent (after a
  // daemon restart or cache eviction), so continuity survives the in-memory cache.
  await restoreChannelSession(agent, sessionKey);
  if (signal?.aborted) {
    agent.dispose({ skipSessionLearning: true });
    signal.throwIfAborted();
  }
  // Bound cache size: drop the least-recently-used agent.
  if (channelAgentCache.size >= CHANNEL_AGENT_MAX) {
    let lruKey: string | undefined;
    let lruTime = Infinity;
    for (const [key, cached] of channelAgentCache) {
      if (cached.lastUsed < lruTime) {
        lruTime = cached.lastUsed;
        lruKey = key;
      }
    }
    if (lruKey) evictChannelAgent(lruKey);
  }
  channelAgentCache.set(sessionKey, { agent, lastUsed: now, runtimeIdentity });
  return {
    agent,
    effectiveRuntime: { ...runtimeResolved, model, egress: runtimeResolved.egress ?? 'cloud' },
  };
}

function isChannelAllowlistedSender(
  channel: { getAllowedUsers?: () => string[] },
  message: { sender?: { id?: string; username?: string }; channel?: { isGroup?: boolean; isDM?: boolean } },
): boolean {
  if (typeof channel.getAllowedUsers !== 'function') return false;
  const listed = channel.getAllowedUsers();
  if (!listed || listed.length === 0) return false;
  const identities = (message.channel?.isGroup || message.channel?.isDM === false
    ? [message.sender?.id]
    : [message.sender?.id, message.sender?.username]).filter(
    (value): value is string => Boolean(value),
  );
  if (identities.length === 0) return false;
  const allowed = new Set(listed.map((entry) => entry.trim().replace(/^@/, '').toLowerCase()));
  return identities.some((identity) => allowed.has(identity.trim().replace(/^@/, '').toLowerCase()));
}

type MessagingSnapshotPart = {
  source: 'agent-cache' | 'session-store' | 'companion-history' | 'local-map';
  transcript: string;
  readState: 'ok' | 'failed';
};

function readFailure(source: MessagingSnapshotPart['source'], err: unknown): {
  ok: false;
  source: MessagingSnapshotPart['source'];
  error: string;
} {
  return {
    ok: false,
    source,
    error: err instanceof Error ? err.message : 'read failed',
  };
}

async function loadMessagingSessionSnapshot(
  sessionKey: string,
): Promise<
  | {
    ok: true;
    lastActivityAt: number | null;
    transcript: string;
    parts: MessagingSnapshotPart[];
  }
  | { ok: false; source: MessagingSnapshotPart['source']; error: string }
> {
  let lastActivityAt: number | null = null;
  const consider = (at: number | null, text: string): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (at !== null && Number.isFinite(at)) {
      lastActivityAt = lastActivityAt === null ? at : Math.max(lastActivityAt, at);
    }
  };

  let agentText = '';
  const cached = channelAgentCache.get(sessionKey);
  if (cached) {
    try {
      const history = cached.agent.getChatHistory?.() ?? [];
      agentText = history
        .map((entry) => {
          const content = typeof entry.content === 'string' ? entry.content.trim() : '';
          return content ? `${entry.type}: ${content}` : '';
        })
        .filter((line) => line.length > 0)
        .join('\n');
      consider(cached.lastUsed, agentText);
    } catch (err) {
      return readFailure('agent-cache', err);
    }
  }

  let storeText = '';
  try {
    const { getSessionStore } = await import('../../persistence/session-store.js');
    const { sessionMessagesTranscript } = await import('../../channels/messaging-session-reset.js');
    const store = getSessionStore();
    const read = await store.readSessionFileState(sessionKey);
    if (read.state === 'unreadable') {
      return readFailure('session-store', new Error(read.error));
    }
    if (read.state === 'ok' && read.session.messages.length > 0) {
      const at = read.session.lastAccessedAt instanceof Date
        ? read.session.lastAccessedAt.getTime()
        : Date.parse(String(read.session.lastAccessedAt));
      storeText = sessionMessagesTranscript(read.session.messages);
      consider(Number.isFinite(at) ? at : null, storeText);
    }
  } catch (err) {
    return readFailure('session-store', err);
  }

  let companionText = '';
  try {
    const { readCompanionHistoryForReset } = await import('../../companion/channel-history.js');
    const read = readCompanionHistoryForReset(sessionKey, process.env);
    if (read.state === 'unreadable') {
      return readFailure('companion-history', new Error(read.error));
    }
    if (read.state === 'ok') {
      companionText = read.transcript;
      consider(read.updatedAtMs, companionText);
    }
  } catch (err) {
    return readFailure('companion-history', err);
  }

  const localText = (companionChannelHistories.get(sessionKey) ?? [])
    .map((turn) => `${turn.role}: ${turn.content}`)
    .filter((line) => line.trim().length > 2)
    .join('\n');
  const localAt = companionChannelActivityAt.get(sessionKey);
  if (localAt !== undefined) consider(localAt, localText);

  const parts: MessagingSnapshotPart[] = [
    { source: 'agent-cache', transcript: agentText.trim(), readState: 'ok' },
    { source: 'session-store', transcript: storeText.trim(), readState: 'ok' },
    { source: 'companion-history', transcript: companionText.trim(), readState: 'ok' },
    { source: 'local-map', transcript: localText.trim(), readState: 'ok' },
  ];
  return {
    ok: true,
    lastActivityAt,
    transcript: parts.map((part) => part.transcript).filter((text) => text.length > 0).join('\n\n'),
    parts,
  };
}

/**
 * Before a channel turn continues, apply the configured messaging reset.
 * mode none returns before any session read. A present config file that
 * cannot be read or parsed, now or when the configuration was loaded,
 * cancels before any session read, and so do config files that now describe
 * another `session_reset` than the loaded one (another current directory, an
 * edit) and a relative archive directory. Each store the
 * reset would clear is archived first. A failed archive of any one of them
 * cancels the clear and every store stays in place. The policy is read again
 * right before the archive and before each erase; a change stops the reset
 * at that step. The session file is archived as the bytes it holds right
 * then, read once under its lock: an encrypted file gives an encrypted copy,
 * whatever changed since the snapshot. The other stores follow the at-rest
 * rule of those bytes, and the erase only runs on these same bytes: it reads
 * the file again, compares and empties it in one section under the session
 * lock, so a turn written after the archive is never emptied with it. The
 * session's SQLite index rows are deleted inside that same section, and the
 * companion history is compared and emptied the same way under the file lock
 * its turn writes take.
 */
async function maybeResetInboundMessagingSession(sessionKey: string): Promise<void> {
  const {
    applyChannelMessagingSessionReset,
    resolveMessagingSessionResetArchiveDir,
    resolveSessionResetPolicy,
    sessionMessagesTranscript,
  } = await import('../../channels/messaging-session-reset.js');
  const { messagingResetSessionConfig } = await import('../../config/toml-config.js');
  const os = await import('node:os');
  let loadedPolicy: MessagingSessionResetPolicy;
  try {
    loadedPolicy = resolveSessionResetPolicy(messagingResetSessionConfig());
  } catch (err) {
    logger.warn('messaging session reset policy unavailable, keeping the session', {
      error: err instanceof Error ? err.message : 'unavailable',
    });
    return;
  }
  const policy = loadedPolicy;
  if (policy.mode === 'none') return;
  /**
   * Reads the policy again, files and loaded section, and throws when it is
   * no longer the one this reset decided on. Called right before each write
   * or erase: a config file edited while the reset runs stops it at the next
   * step. What an earlier step already erased stays erased, and archived.
   */
  const confirmPolicy = (step: MessagingResetStep): void => {
    runMessagingResetStepHookForTests(step);
    const again = resolveSessionResetPolicy(messagingResetSessionConfig());
    if (again.mode !== policy.mode || again.idleMinutes !== policy.idleMinutes || again.atHour !== policy.atHour) {
      throw new Error(`messaging reset policy changed before ${step}`);
    }
  };
  let archiveDir: string;
  try {
    archiveDir = resolveMessagingSessionResetArchiveDir(process.env, os.homedir());
  } catch (err) {
    logger.warn('messaging session reset archive directory refused, keeping the session', {
      error: err instanceof Error ? err.message : 'refused',
    });
    return;
  }

  const { clearCompanionChannelHistoryIfUnchanged } = await import('../../companion/channel-history.js');
  const now = Date.now();
  const snapshot = await loadMessagingSessionSnapshot(sessionKey);
  if (!snapshot.ok) {
    logger.warn('messaging session reset cancelled because a memory read failed', {
      sessionHash: hashForLog(sessionKey),
      source: snapshot.source,
    });
    return;
  }
  try {
    confirmPolicy('archive');
  } catch (err) {
    logger.warn('messaging session reset policy changed before archive, keeping the session', {
      sessionHash: hashForLog(sessionKey),
      error: err instanceof Error ? err.message : 'changed',
    });
    return;
  }
  // The session file is archived as it is on disk now: its bytes, read once
  // under the session lock, never decoded and written again. Whatever wrote
  // the file since the snapshot, the copy keeps the file's at-rest state.
  const { getSessionStore } = await import('../../persistence/session-store.js');
  const store = getSessionStore();
  const provedStore = (snapshot.parts.find((part) => part.source === 'session-store')?.transcript ?? '').trim();
  let copy: SessionFileCopy;
  try {
    copy = await store.readSessionFileCopy(sessionKey);
  } catch (err) {
    logger.warn('messaging session reset could not copy the session, keeping it', {
      sessionHash: hashForLog(sessionKey),
      error: err instanceof Error ? err.message : 'copy failed',
    });
    return;
  }
  const keep = (reason: string): void => {
    logger.warn('messaging session reset cancelled before archive, keeping the session', {
      sessionHash: hashForLog(sessionKey),
      reason,
    });
  };
  if (copy.state === 'unreadable') return keep('session file unreadable');
  const copied = copy.state === 'ok' ? sessionMessagesTranscript(copy.session.messages).trim() : '';
  if (copied !== provedStore) return keep('session contents changed before archive');
  // The rule is read from the copied bytes, not from the snapshot.
  const protection = store.contentProtection(copy.state === 'ok' ? copy.session : null);
  if (protection.encrypt && copy.state === 'ok' && !copy.sealedAtRest && copy.session.messages.length > 0) {
    // Encryption is required but the file still holds its messages in clear:
    // a verbatim copy would be a new plaintext file. The next save seals it.
    return keep('session not yet encrypted at rest');
  }
  // The four stores may repeat the same turns: all are sealed, not only the session.
  let sealer: MessagingArchiveSealer | undefined;
  if (protection.encrypt) {
    const { openSessionText, sealSessionText } = await import('../../persistence/session-content.js');
    const keyPath = protection.keyPath;
    sealer = {
      seal: (transcript) => sealSessionText(transcript, keyPath),
      open: (sealed) => openSessionText(sealed, keyPath),
    };
  }
  const archivedBytes = copy.state === 'ok' ? copy.bytes : null;
  const parts = snapshot.parts.map((part) =>
    part.source === 'session-store' && archivedBytes ? { ...part, raw: archivedBytes } : part,
  );
  const outcome = await applyChannelMessagingSessionReset({
    sessionKey,
    now,
    policy,
    snapshot,
    parts,
    archiveDir,
    ...(sealer ? { sealer } : {}),
    resetSession: async () => {
      runMessagingResetStepHookForTests('erase');
      const sessionRead = await store.readSessionFileCopy(sessionKey);
      if (sessionRead.state === 'unreadable') {
        throw new Error(sessionRead.error);
      }
      // Only the bytes that were archived may be erased.
      const sameFile = sessionRead.state === 'ok'
        ? archivedBytes !== null && sessionRead.bytes.equals(archivedBytes)
        : archivedBytes === null;
      if (!sameFile) {
        throw new Error('session contents changed before erase');
      }
      const protectionNow = store.contentProtection(sessionRead.state === 'ok' ? sessionRead.session : null);
      if (protectionNow.encrypt !== protection.encrypt) {
        throw new Error('session protection changed before erase');
      }
      // Companion history: read, compared and renamed under the history file
      // lock that every companion turn write takes.
      confirmPolicy('companion-clear');
      const provedCompanion = snapshot.parts.find((part) => part.source === 'companion-history')?.transcript ?? '';
      const cleared = clearCompanionChannelHistoryIfUnchanged(sessionKey, provedCompanion, process.env, now, {
        beforeWrite: () => confirmPolicy('companion-rename'),
      });
      if (!cleared.ok) {
        throw new Error(cleared.error);
      }
      if (sessionRead.state === 'ok' && sessionRead.session.messages.length > 0 && archivedBytes) {
        // Compared and emptied in one section under the session lock: a turn
        // written since the archive keeps the file, and the reset stops here.
        const outcome = await store.clearSessionMessagesIfUnchanged(sessionKey, archivedBytes, {
          encrypt: protection.encrypt,
          beforeRead: () => confirmPolicy('session-save'),
          beforeIndexPurge: () => confirmPolicy('index-purge'),
          beforeWrite: () => confirmPolicy('session-rename'),
        });
        if (outcome === 'changed') throw new Error('session contents changed before erase');
        if (outcome === 'protection-changed') throw new Error('session protection changed before erase');
      }
      confirmPolicy('memory-evict');
      companionChannelHistories.delete(sessionKey);
      companionChannelActivityAt.delete(sessionKey);
      evictChannelAgent(sessionKey, true);
    },
  });
  if (outcome.action === 'cancelled') {
    logger.warn('messaging session reset cancelled', {
      sessionHash: hashForLog(sessionKey),
      reason: outcome.reason,
      error: outcome.error,
    });
  }
}

async function resetInboundMessagingSessionQuietly(sessionKey: string): Promise<void> {
  try {
    await maybeResetInboundMessagingSession(sessionKey);
  } catch (resetErr) {
    logger.warn('messaging session reset skipped', {
      sessionHash: hashForLog(sessionKey),
      error: resetErr instanceof Error ? resetErr.message : 'failed',
    });
  }
}

export async function registerAIMessageHandler(manager: import('../../channels/index.js').ChannelManager): Promise<void> {
  inboundStopping = false;
  if (aiHandlerRegistered) return;
  aiHandlerRegistered = true;

  // Named so the /goal continuation can re-enter the same handler.
  inboundAIHandler = async function handleInbound(message, channel): Promise<void> {
    if (process.env.CODEBUDDY_INBOUND_AUTONOMY === 'true' && inboundStopping) return;
    let inboundGeneration: InboundGeneration | undefined;
    let inboundScope: string | undefined;
    let releaseTranscriptSnapshotHold: (() => void) | undefined;
    let generativeSessionKey: string | undefined;
    let generativeTurnEngaged = false;
    let cognitiveTurn: ChannelCognitiveTurn | null = null;
    let deliveryState: 'not_started' | 'started' | 'delivered' = 'not_started';
    // Opt-in progressive reply (CODEBUDDY_CHANNEL_STREAM_EDITS); undefined ⇒ today's delivery.
    let streamEditor: ChannelStreamEditor | undefined;
    let streamEditorSettled = false;
    let runWidget: TelegramRunWidget | undefined;
    try {
      // Capture at intake, before any asynchronous pairing/import work. A message
      // already received when /stop arrives belongs to the old generation.
      if (process.env.CODEBUDDY_INBOUND_AUTONOMY === 'true') {
        // Bots never receive pairing replies, and authenticated robot prompts
        // carry no slash authority. Public adapters remain closed as well.
        if (message.sender?.isBot && (!authenticatedRobotMessages?.has(message) || message.content?.trim().startsWith('/'))) return;
        const accountToken = (channel as unknown as { config?: { token?: string } }).config?.token ?? 'default';
        const account = message.channel.botId ?? createHash('sha256').update(accountToken).digest('hex');
        inboundScope = JSON.stringify([channel.type, account, message.channel.id, message.threadId ?? '']);
        inboundControls ??= new InboundControlRegistry(path.join(process.env.HOME || process.env.USERPROFILE || '', '.codebuddy', 'inbound-sessions.json'));
        inboundGeneration = inboundControls.capture(inboundScope, message.sessionKey || 'default-global');
      }
      // 1. DM pairing gate — unapproved senders get a code, then we stop.
      // A sender already on the channel static allowlist skipped pairing in the
      // adapter; do not re-gate them here (pairing default-on would otherwise
      // refuse the operator's own Telegram id).
      const { checkDMPairing, getDMPairing } = await import('../../channels/core.js');
      if (!isChannelAllowlistedSender(channel, message)) {
        const pairingStatus = await checkDMPairing(message);
        if (!pairingStatus.approved) {
          const pairing = getDMPairing();
          const pairingMsg = pairing.getPairingMessage(pairingStatus);
          if (pairingMsg) {
            await channel.send({
              channelId: message.channel.id,
              content: pairingMsg,
              replyTo: message.id,
            });
          }
          return;
        }
      }

      // These opt-in policies further restrict the existing pairing/allowlist gate.
      if (process.env.CODEBUDDY_CHANNEL_INBOUND_POLICY === 'true') {
        const { getGroupSecurity } = await import('../../channels/group-security.js');
        if (!getGroupSecurity().shouldProcess(message).allowed) return;
        if (message.channel.isDM) {
          const { getDMPolicyEngine } = await import('../../channels/dm-policy/engine.js');
          const engine = getDMPolicyEngine();
          const decision = engine.evaluate({
            messageId: message.id,
            senderId: message.sender.id,
            channelType: channel.type,
            channelId: message.channel.id,
            content: message.content,
            hasAttachments: Boolean(message.attachments?.length),
            attachmentTypes: message.attachments?.map((attachment) => attachment.type),
            isFirstContact: engine.getReputation(message.sender.id).interactions === 0,
            timestamp: message.timestamp,
          });
          engine.updateReputation({ senderId: message.sender.id, type: 'neutral', scoreAdjustment: 0 });
          // Queue/challenge/forward require their own operator workflow. Fail closed.
          if (decision.action !== 'allow') return;
        }
      }
      const { MessagePreprocessor } = await import('../../channels/message-preprocessing.js');
      const preprocessed = await MessagePreprocessor.getInstance().preprocess(message, { enableTranscription: false });
      message = { ...message, content: preprocessed.processedContent };

      // Nothing to answer (e.g. a non-text message with no transcription).
      if (!message.content || !message.content.trim()) {
        return;
      }

      let sessionKey = message.sessionKey || 'default-global';
      if (inboundGeneration && inboundScope && inboundControls) {
        const command = message.content.trim().match(/^\/(stop|new)(?:@\S+)?\s*$/i)?.[1]?.toLowerCase();
        if (command) {
          const { resolveCompanionIdentity } = await import('../../companion/companion-identity.js');
          const allowedUsers = channel.getAllowedUsers?.() ?? [];
          const owner = !message.sender?.isBot && (isChannelAllowlistedSender(channel, message) || (channel.type === 'telegram' && resolveCompanionIdentity({
            channel: 'telegram', chatId: message.channel.id, isGroup: message.channel.isGroup || message.channel.isDM === false,
            senderId: message.sender?.id, senderUsername: message.sender?.username,
            allowedUsers, env: process.env,
          }).role === 'owner'));
          if (!owner) {
            await channel.send({ channelId: message.channel.id, content: 'Commande réservée au propriétaire.' });
            return;
          }
          const oldKey = inboundControls.interrupt(inboundScope, command === 'new');
          if (oldKey) {
            channelAgentCache.get(oldKey)?.agent.abortCurrentOperation?.();
            evictChannelAgent(oldKey, true);
            companionChannelHistories.delete(oldKey);
            companionChannelActivityAt.delete(oldKey);
            recentLisaSelfieSessions.delete(oldKey);
          }
          await channel.send({ channelId: message.channel.id, content: command === 'new' ? 'Nouvelle conversation créée.' : 'Conversation arrêtée.' });
          return;
        }
        sessionKey = inboundGeneration.sessionKey;
        inboundGeneration.assertCurrent();
        const generation = inboundGeneration;
        // Every delivery entry point checks the captured generation, including
        // optional media/previews that resume after an asynchronous provider.
        channel = new Proxy(channel, {
          get(target, property) {
            const value: unknown = Reflect.get(target, property, target);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
              if (/^(send|edit)/.test(String(property))) generation.assertCurrent();
              return Reflect.apply(value, target, args);
            };
          },
        });
      }

      try {
        const { observeInboundForAwayPause } = await import('../../companion/away-mode.js');
        observeInboundForAwayPause(channel.type, message.content);
      } catch {
        /* travel-mode pause is optional and must never block inbound chat */
      }

      // Two /new mechanisms coexist: with CODEBUDDY_INBOUND_AUTONOMY the owner-only
      // inbound registry above already owns /stop, /new and the session rotation;
      // otherwise the channel session pointer does. /goal works in both modes.
      const originalSessionKey = message.sessionKey || 'default-global';
      if (!inboundGeneration) sessionKey = channelSessionKey(originalSessionKey);
      message = { ...message, sessionKey };
      const controlCommand = inboundGeneration
        ? message.content.trim().match(/^\/(goal)(?:@\S+)?(?:\s+([\s\S]*))?$/i)
        : message.content.trim().match(/^\/(new|stop|goal)(?:@\S+)?(?:\s+([\s\S]*))?$/i);
      if (controlCommand) {
        const command = controlCommand[1]!.toLowerCase();
        const { getGoalManager } = await import('../../goals/goal-manager.js');
        if (command === 'stop' || command === 'new') {
          channelTurnEpochs.set(sessionKey, (channelTurnEpochs.get(sessionKey) ?? 0) + 1);
          channelTurnControllers.get(sessionKey)?.abort(new ChannelTurnCancelledError());
          channelAgentCache.get(sessionKey)?.agent.abortCurrentOperation();
          getGoalManager(sessionKey).pause('channel-stop');
          if (command === 'new') {
            // Keep the old session intact; persist a new conversation pointer.
            rotateChannelSession(originalSessionKey);
            clearSessionModelOverride(sessionKey);
          }
          await channel.send({ channelId: message.channel.id, content: command === 'stop' ? 'Arrêt demandé pour cette conversation.' : 'Nouvelle conversation ouverte.', replyTo: message.id });
          return;
        }
        const { handleGoal } = await import('./goal-handler.js');
        const result = await handleGoal((controlCommand[2] ?? '').split(/\s+/).filter(Boolean), { sessionKey });
        if (result.entry) await channel.send({ channelId: message.channel.id, content: String(result.entry.content), replyTo: message.id });
        if (!result.passToAI || !result.prompt) return;
        message = { ...message, content: result.prompt, isCommand: false, contentType: 'text' };
      }

      // On-demand camera share (« qu'est-ce que tu vois ? ») — Telegram only.
      // The photo sender is scoped to the requesting chat, not the global alert chat.
      if (channel.type === 'telegram') {
        try {
          const { maybeHandleCameraShareRequest } = await import('../../companion/camera-share.js');
          const share = await maybeHandleCameraShareRequest(message.content, {
            surface: 'telegram',
            inboundChatId: message.channel.id,
            rootDir: process.cwd(),
            sendPhoto: async (caption, imagePath) => {
              const imageChannel = channel as {
                sendImageFile?: (channelId: string, imagePath: string, caption?: string) => Promise<void>;
                send: (outbound: {
                  channelId: string;
                  content: string;
                  replyTo?: string;
                  attachments?: Array<{
                    type: 'image';
                    filePath?: string;
                    fileName?: string;
                    mimeType?: string;
                  }>;
                }) => Promise<{ success: boolean }>;
              };
              if (typeof imageChannel.sendImageFile === 'function') {
                await imageChannel.sendImageFile(message.channel.id, imagePath, caption);
                return true;
              }
              const path = await import('node:path');
              const extension = path.extname(imagePath).slice(1).toLowerCase();
              const sent = await imageChannel.send({
                channelId: message.channel.id,
                content: caption,
                replyTo: message.id,
                attachments: [{
                  type: 'image',
                  filePath: imagePath,
                  fileName: path.basename(imagePath),
                  mimeType: extension === 'jpg' || extension === 'jpeg'
                    ? 'image/jpeg'
                    : `image/${extension || 'png'}`,
                }],
              });
              return Boolean(sent?.success);
            },
          });
          if (share) {
            await channel.send({
              channelId: message.channel.id,
              content: share.spokenReply,
              replyTo: message.id,
            });
            return;
          }
        } catch (cameraShareErr) {
          logger.warn('Camera share channel path failed', {
            error: cameraShareErr instanceof Error ? cameraShareErr.message : String(cameraShareErr),
          });
        }
      }

      // Lisa selfie — cache-first, BEFORE the LLM. Companion profile has no tools,
      // so a description of lisa_selfie / image_generate never fires here.
      if (
        process.env.CODEBUDDY_LISA_SELFIE !== 'false'
        && isCompanionSurfaceEnabled()
      ) {
        try {
          const { tryServeCompanionSelfie } = await import('../../companion/lisa-selfie-router.js');
          const previousSelfie = recentLisaSelfieSessions.get(sessionKey);
          const hasRecentSelfie = previousSelfie !== undefined
            && Date.now() - previousSelfie.at <= LISA_SELFIE_CONTINUATION_TTL_MS;
          if (previousSelfie && !hasRecentSelfie) recentLisaSelfieSessions.delete(sessionKey);
          const served = await tryServeCompanionSelfie(message.content, {
            surface: channel.type === 'telegram' ? 'telegram' : 'mobile',
            hasRecentSelfie,
            includeImageBytes: false,
          });
          if (served) {
            await serializeChannelTurn(sessionKey, async () => {
            await resetInboundMessagingSessionQuietly(sessionKey);
            if (served.imagePath) {
              const ch = channel as {
                sendImageFile?: (id: string, p: string, c?: string) => Promise<void>;
                send: (m: {
                  channelId: string;
                  content: string;
                  attachments?: Array<{
                    type: 'image';
                    filePath?: string;
                    data?: string;
                    fileName?: string;
                    mimeType?: string;
                  }>;
                  replyTo?: string;
                }) => Promise<{ success: boolean }>;
              };
              if (typeof ch.sendImageFile === 'function') {
                await ch.sendImageFile(message.channel.id, served.imagePath, served.caption);
              } else {
                const pathMod = await import('node:path');
                const ext = pathMod.extname(served.imagePath).slice(1) || 'png';
                await ch.send({
                  channelId: message.channel.id,
                  content: served.caption,
                  replyTo: message.id,
                  attachments: [
                    {
                      type: 'image',
                      filePath: served.imagePath,
                      fileName: pathMod.basename(served.imagePath),
                      mimeType: served.mimeType
                        ?? (ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`),
                    },
                  ],
                });
              }
              recentLisaSelfieSessions.set(sessionKey, {
                at: Date.now(),
                mood: served.style ?? 'portrait',
                contentTier: served.contentTier,
              });
            } else {
              await channel.send({
                channelId: message.channel.id,
                content: served.caption,
                replyTo: message.id,
              });
            }
            // The selfie IS a turn of the conversation: without this the next
            // companion prompt has no trace of the photo that was just sent.
            rememberCompanionChannelTurn(sessionKey, message.content, served.caption);
            }, { signal: inboundGeneration?.signal });
            return;
          }
        } catch (selfieErr) {
          logger.warn('Lisa selfie channel path failed', {
            error: selfieErr instanceof Error ? selfieErr.message : String(selfieErr),
          });
          // fall through to normal AI handler
        }
      }

      const botId = message.channel?.botId;
      logger.info('Channel inbound message', {
        channelType: channel.type,
        sessionHash: hashForLog(sessionKey),
        botHash: hashForLog(botId),
        messageHash: hashForLog(message.id),
        contentType: message.contentType || 'text',
        contentLength: message.content.length,
        attachmentCount: message.attachments?.length ?? 0,
      });

      const normalizedMessage = normalizeConversationalSlashMessage(message);
      if (normalizedMessage !== message) {
        message = normalizedMessage;
        logger.info('Channel slash prompt reclassified as conversation', {
          channelType: channel.type,
          sessionHash: hashForLog(sessionKey),
          messageHash: hashForLog(message.id),
        });
      }

      // /council <task> — convene the multi-LLM council (ask several capable
      // LLMs, an impartial judge keeps the best, and it learns which model is
      // best per task type over time). `/council` alone shows the scoreboard.
      // Trigger is forgiving: optional leading slash + FR alias `conseil`.
      const councilCmd = message.content.trim().match(/^\/?(?:council|conseil)\b\s*([\s\S]*)$/i);
      if (councilCmd && !(inboundGeneration && message.sender?.isBot)) {
        const task = (councilCmd[1] || '').trim();
        await channel.send({
          channelId: message.channel.id,
          content: task
            ? `🧠 Council sur « ${task.slice(0, 100)} » — j'interroge plusieurs IA, je juge et j'apprends… (≈30 s)`
            : '📊 Scoreboard du council…',
          replyTo: message.id,
        });
        const lines: string[] = [];
        try {
          const { runCouncil } = await import('../../commands/council.js');
          await runCouncil(task, task ? {} : { scoreboard: true }, (s) => lines.push(s));
        } catch (councilErr) {
          lines.push(`❌ Council a échoué : ${councilErr instanceof Error ? councilErr.message : String(councilErr)}`);
        }
        const full = lines.join('\n').trim() || '(aucune sortie)';

        // Render the aligned tables (📊 détail par IA + learned ranking) in a
        // monospace code block so Telegram's proportional font doesn't break the
        // padded columns; the prose (the winning answer) stays normal text.
        let tableStart = full.indexOf('📊 Détail par IA');
        if (tableStart < 0) tableStart = full.search(/Learned model ranking|No council history/);
        const prose = tableStart >= 0 ? full.slice(0, tableStart).trim() : full;
        const tables = tableStart >= 0 ? full.slice(tableStart).trim() : '';

        // Telegram caps messages ~4096 chars; flush on line boundaries. Tables
        // go in an HTML <pre> block (monospace) — HTML is the robust mode: inside
        // <pre> only &, <, > need escaping (vs MarkdownV2's ~18 escapes / legacy
        // Markdown's fragility). See Telegram Bot API "Formatting options".
        const htmlEscape = (s: string): string =>
          s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const sendChunked = async (text: string, mono: boolean): Promise<void> => {
          if (!text) return;
          const limit = mono ? 3500 : 3800;
          let buf = '';
          const flush = async () => {
            if (!buf) return;
            await channel.send({
              channelId: message.channel.id,
              content: mono ? '<pre>' + htmlEscape(buf) + '</pre>' : buf,
              parseMode: mono ? 'html' : undefined,
            });
            buf = '';
          };
          for (const ln of text.split('\n')) {
            if (buf.length + ln.length + 1 > limit) await flush();
            buf += (buf ? '\n' : '') + ln;
          }
          await flush();
        };

        await sendChunked(prose, false);
        await sendChunked(tables, true);
        return;
      }

      // Remote tool-approval over Telegram. A daemon has no interactive terminal,
      // so tools that need confirmation fail closed. Instead: intercept
      // `/approve <id>` / `/deny <id>` and resolve the pending approval (the agent
      // turn that requested it is blocked awaiting it, on another concurrent
      // message), and register THIS chat as the approval channel + wire it into
      // the confirmation service so the daemon ASKS the user instead of failing.
      const { getRemoteApprovalService } = await import('../../security/remote-approval.js');
      const approvalSvc = getRemoteApprovalService();
      const approvalCmd = message.content.trim().match(/^\/(approve|deny)\s+(\S+)/i);
      const { resolveCompanionIdentity } = await import('../../companion/companion-identity.js');
      const telegramChannel = channel as unknown as { config?: { allowedUsers?: string[] } };
      const approvalScope = `${channel.type}:${sessionKey}`;
      const buttonApprovals = process.env.CODEBUDDY_CHANNEL_APPROVAL_BUTTONS === 'true';
      const configuredOwners = (channel as unknown as { config?: { options?: { approvalOwners?: unknown } } }).config?.options?.approvalOwners;
      const explicitOwner = buttonApprovals && ['discord', 'slack'].includes(channel.type) && Array.isArray(configuredOwners) && configuredOwners.includes(message.sender?.id);
      const telegramSender = message.sender?.id;
      const telegramSenderAuthorized = Boolean(telegramSender && (
        telegramSender === message.channel.id ||
        telegramChannel.config?.allowedUsers?.includes(telegramSender) ||
        (message.sender?.username && telegramChannel.config?.allowedUsers?.some((user) => user.replace(/^@/, '').toLowerCase() === message.sender.username?.toLowerCase()))
      ));
      // Inbound autonomy: a bot sender never approves (authenticated robot prompts carry no authority).
      const approvalOwner = !(inboundGeneration && message.sender?.isBot) && (explicitOwner || (channel.type === 'telegram' && telegramSenderAuthorized && resolveCompanionIdentity({
        channel: 'telegram',
        chatId: message.channel.id,
        isGroup: message.channel.isGroup || message.channel.isDM === false,
        senderId: message.sender?.id,
        senderUsername: message.sender?.username,
        allowedUsers: telegramChannel.config?.allowedUsers ?? [],
        env: process.env,
      }).role === 'owner'));
      if (approvalCmd && approvalCmd[1] && approvalCmd[2]) {
        if (!approvalOwner) {
          await channel.send({ channelId: message.channel.id, content: 'Confirmation réservée au propriétaire.', replyTo: message.id });
          return;
        }
        const ok = approvalCmd[1].toLowerCase() === 'approve';
        const reqId = approvalCmd[2];
        const accepted = approvalSvc.handleResponse(reqId, ok, approvalScope);
        await channel.send({
          channelId: message.channel.id,
          content: accepted ? `${ok ? '✅ Approuvé' : '🚫 Refusé'} : ${reqId}` : 'Demande inconnue, expirée ou destinée à une autre conversation.',
          replyTo: message.id,
        });
        return;
      }
      if (approvalOwner) {
        approvalSvc.registerChannel(approvalScope, async (msg, request) => {
          if (channel.type === 'telegram' && process.env.CODEBUDDY_TELEGRAM_WIDGETS === 'true') {
            const { TelegramChannel } = await import('../../channels/telegram/client.js');
            if (channel instanceof TelegramChannel && await channel.sendWidgetApproval(
              message.channel.id, message.sender.id, request.expiresAt.getTime(),
              async (approved) => approvalSvc.handleResponse(request.id, approved, approvalScope),
              undefined, { toolName: request.toolName, summary: request.summary },
            )) return;
          }
          await channel.send({ channelId: message.channel.id, content: msg, ...(buttonApprovals ? {
            buttons: [
              { type: 'callback' as const, text: 'Approuver', data: `/approve ${request.id}` },
              { type: 'callback' as const, text: 'Refuser', data: `/deny ${request.id}` },
            ],
          } : {}) });
        });
        const { ConfirmationService } = await import('../../utils/confirmation-service.js');
        ConfirmationService.getInstance().setRemoteApprovalService(approvalSvc);
      }

      // 2. Context-adaptive agent reply (« comme Claude »): the agent's own
      //    query-classifier + buildForQuery scale the system prompt to the
      //    request (a greeting → minimal ~800B prompt, NOT the 73KB legacy),
      //    and tools load on demand — RAG selects only the relevant ~15 and the
      //    `tool_search` meta-tool pulls more when actually needed. Bounded
      //    rounds keep a simple chat fast while a real task can still act.
      const { resolveProviderFromEnv } = await import('../../fleet/peer-chat-client-factory.js');
      const knownProviders = ['ollama', 'chatgpt', 'chatgpt-oauth', 'gemini', 'gemini-cli', 'grok', 'anthropic'];
      const preferredProvider =
        process.env.CODEBUDDY_PROVIDER && knownProviders.includes(process.env.CODEBUDDY_PROVIDER)
          ? process.env.CODEBUDDY_PROVIDER
          : 'auto';
      const resolved = resolveProviderFromEnv(preferredProvider as never);

      const { getRouteAgentConfig, resolveRoute } = await import('../../channels/core.js');
      const agentConfig = getRouteAgentConfig(message);
      // The "route" tier only counts an EXPLICITLY matched route — a
      // matchType of 'default' is the router-wide fallback and must not
      // outrank a bot persona (it lands in the route-default tier instead).
      const resolvedRoute = resolveRoute(message);
      const routeModel =
        resolvedRoute && resolvedRoute.matchType !== 'default' ? resolvedRoute.agent?.model : undefined;

      // /model — per-conversation model override (Hermes parity: session tier).
      // `/model` shows the effective model + source, `/model <name>` overrides
      // this chat, `/model reset` reverts to the channel/global tiers. Handled
      // before the agent so it never burns an LLM turn. `(?:@\S+)?` accepts
      // Telegram's `/model@BotName` group form.
      const modelCmd = message.content.trim().match(/^\/model(?:@\S+)?(?:\s+(\S+))?\s*$/i);
      if (modelCmd) {
        const arg = modelCmd[1];
        const personaForShow = botId ? channelBotPersonas.get(botId) : undefined;
        const effective = (): string => {
          const { model, source } = resolveChannelModel({
            sessionOverride: getSessionModelOverride(sessionKey),
            routeModel,
            personaModel: personaForShow?.model,
            routeDefaultModel: agentConfig.model,
            globalModel: resolved?.model || 'indisponible',
          });
          return `${model} (source : ${source})`;
        };
        let reply: string;
        if (!arg) {
          reply = `Modèle : ${effective()} — /model <nom> pour changer, /model reset pour annuler`;
        } else if (arg.toLowerCase() === 'reset') {
          clearSessionModelOverride(sessionKey);
          reply = `Override retiré. Modèle effectif : ${effective()}`;
        } else if (!MODEL_NAME_PATTERN.test(arg)) {
          reply = 'Nom de modèle invalide. Usage : /model <nom> | /model reset | /model';
        } else {
          setSessionModelOverride(sessionKey, arg);
          reply = `✅ Modèle de cette conversation : ${arg} — appliqué dès le prochain message. Si le modèle est invalide, /model reset pour revenir.`;
        }
        await channel.send({ channelId: message.channel.id, content: reply, replyTo: message.id });
        return;
      }

      let goalOutcome: import('../../goals/goal-loop.js').GoalTurnOutcome | null = null;
      const goalEpoch = channelTurnEpochs.get(sessionKey);
      const queuedAt = Date.now();
      await approvalSvc.withChannel(approvalScope, () => serializeChannelTurn(sessionKey, async (turn) => {
      await resetInboundMessagingSessionQuietly(sessionKey);
      const queueWaitMs = Date.now() - queuedAt;
      if (queueWaitMs >= 1_000) {
        logger.info('Channel turn dequeued after waiting', {
          channelType: channel.type,
          sessionHash: hashForLog(sessionKey),
          messageHash: hashForLog(message.id),
          queueWaitMs,
        });
      }
      turn.phase('continuity');
      turn.throwIfAborted();
      // Reuse ONE agent per chat (cached by sessionKey) so multi-turn context
      // persists in-memory across messages; restored from disk on a cold start.
      // botId selects the per-bot persona and is already baked into sessionKey,
      // so different bots keep separate agents + histories.
      const { getCrossChannelConversationBridge } = await import(
        '../../conversation/cross-channel-bridge.js'
      );
      const conversationBridge = getCrossChannelConversationBridge();
      const continuesVoiceConversation =
        !(inboundGeneration && sessionKey.includes(':new:')) &&
        !message.isCommand &&
        !message.content.trim().startsWith('/') &&
        conversationBridge.matchesChannel(
          channel.type,
          message.channel.id,
          message.threadId
        );
      // Snapshot BEFORE appending the current user turn. The current message is
      // supplied separately to the agent and must not appear twice in its prompt.
      const sharedConversationHistory = continuesVoiceConversation
        ? conversationBridge.history()
        : [];
      if (continuesVoiceConversation) {
        const claim = await conversationBridge.claimChannelTurnDurably({
          role: 'user',
          content: message.content,
          channel: channel.type,
          channelId: message.channel.id,
          ...(message.threadId ? { threadId: message.threadId } : {}),
          externalId: message.id,
        });
        turn.throwIfAborted();
        if (claim === 'duplicate') {
          logger.info('Duplicate channel turn skipped before generation', {
            channelType: channel.type,
            sessionHash: hashForLog(sessionKey),
            messageHash: hashForLog(message.id),
          });
          return;
        }
        if (claim === 'failed') {
          throw new Error('shared conversation journal claim failed');
        }
      }
      // Derived after appending the current turn, so an affect/support signal
      // observed on Telegram is available immediately to this very response.
      // The renderer is raw-free: it never repeats transcript text or personal
      // facts and is only used for the explicitly linked companion thread.
      const sharedRelationshipContext = continuesVoiceConversation
        ? conversationBridge.renderRelationshipContext()
        : '';
      const channelPersona = botId ? channelBotPersonas.get(botId) : undefined;
      const companionPersona = /\b(lisa|compagne|compagnon|companion)\b/i.test(
        `${channelPersona?.name ?? ''} ${channelPersona?.systemPrompt ?? ''}`
      );
      const companionConversation =
        (companionPersona || Boolean(channelPersona?.systemPrompt) || continuesVoiceConversation) &&
        process.env.CODEBUDDY_CHANNEL_CONVERSATION !== 'false';
      let companionRoute: CompanionRuntimeRoute | undefined;
      const hasExplicitModel = Boolean(
        getSessionModelOverride(sessionKey) || routeModel || channelPersona?.model
      );
      if (
        (companionPersona || continuesVoiceConversation) &&
        companionConversation &&
        channel.type === 'telegram' &&
        !hasExplicitModel
      ) {
        try {
          const routingHistory = await resolveChannelRoutingHistory(
            sessionKey,
            sharedConversationHistory,
          );
          const { resolveCompanionModelRoute } = await import(
            '../../conversation/companion-model-routing.js'
          );
          companionRoute =
            (await resolveCompanionModelRoute({
              surface: 'telegram',
              text: message.content,
              history: routingHistory,
              env: process.env,
            })) ?? undefined;
          turn.throwIfAborted();
        } catch (error) {
          logger.debug('Companion pilot routing unavailable on channel', {
            channelType: channel.type,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const runtimeResolved =
        resolved ??
        (companionRoute
          ? {
              apiKey: companionRoute.apiKey,
              baseUrl: companionRoute.baseURL,
              model: companionRoute.model,
              egress: companionRoute.egress,
            }
          : null);
      if (!runtimeResolved) {
        logger.warn(
          'No LLM provider for channel chat — set CODEBUDDY_PROVIDER or activate an available companion route'
        );
        const { conversationFailureReply } = await import(
          '../../conversation/conversation-orchestrator.js'
        );
        await channel.send({
          channelId: message.channel.id,
          content: conversationFailureReply(message.content),
          replyTo: message.id,
        });
        return;
      }
      const useCompanionProfile = shouldUseCompanionChannelProfile({
        text: message.content,
        isCommand: message.isCommand === true,
      });
      turn.phase('runtime');
      let agent: import('../../agent/codebuddy-agent.js').CodeBuddyAgent | undefined;
      let effectiveRuntime: {
        apiKey: string;
        baseUrl: string;
        model: string;
        egress: ModelEgress;
      } = {
        apiKey: runtimeResolved.apiKey,
        baseUrl: runtimeResolved.baseUrl,
        model: runtimeResolved.model,
        egress: (runtimeResolved as { egress?: ModelEgress }).egress ?? 'cloud',
      };
      if (!useCompanionProfile) {
        const created = await getOrCreateChannelAgent(
          sessionKey,
          runtimeResolved,
          agentConfig,
          botId,
          routeModel,
          companionRoute,
          inboundGeneration?.signal,
        );
        agent = created.agent;
        effectiveRuntime = created.effectiveRuntime;
      }
      turn.throwIfAborted();

      turn.phase('grounding');
      let attachedImageEvidence: string | undefined;
      // A photo shared with the companion is not an analysis request: it goes
      // through the shared-photo pipeline (privacy posture, reaction contract,
      // album, memory) instead of the analytical evidence card the agent path
      // uses. See `companion/companion-photo.ts`.
      let companionPhotos: import('../../companion/companion-photo.js').PreparedCompanionPhotos | null = null;
      const imageAttachmentCount = message.attachments?.filter((attachment) => attachment.type === 'image').length ?? 0;
      const telegramFileResolver = channel.type === 'telegram' &&
        typeof (channel as unknown as { getFileUrl?: unknown }).getFileUrl === 'function'
        ? (reference: string) => (channel as unknown as { getFileUrl: (fileId: string) => Promise<string> }).getFileUrl(reference)
        : undefined;
      if (imageAttachmentCount > 0 && useCompanionProfile) {
        try {
          const [{ loadChannelPhotos }, { prepareCompanionPhotos }] = await Promise.all([
            import('../../companion/companion-photo-intake.js'),
            import('../../companion/companion-photo.js'),
          ]);
          const loaded = await loadChannelPhotos(message.attachments, {
            ...(telegramFileResolver ? { resolveUrl: telegramFileResolver } : {}),
            signal: turn.signal,
          });
          turn.throwIfAborted();
          companionPhotos = await prepareCompanionPhotos(loaded, {
            caption: message.content,
            model: effectiveRuntime.model,
            baseUrl: effectiveRuntime.baseUrl,
          });
          logger.info('Companion shared-photo perception completed', {
            channelType: channel.type,
            sessionHash: hashForLog(sessionKey),
            messageHash: hashForLog(message.id),
            mode: companionPhotos?.mode,
            accepted: companionPhotos?.photos.length ?? 0,
            rejected: companionPhotos?.rejected.length ?? 0,
          });
        } catch (error) {
          turn.throwIfAborted();
          companionPhotos = null;
          logger.warn('Companion shared-photo perception unavailable', {
            channelType: channel.type,
            sessionHash: hashForLog(sessionKey),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (imageAttachmentCount > 0) {
        const {
          groundAttachedImages,
          renderAttachedImageEvidence,
        } = await import('../../companion/attached-image-grounding.js');
        const visual = await groundAttachedImages(message.attachments, message.content, {
          ...(telegramFileResolver ? { resolveUrl: telegramFileResolver } : {}),
        });
        turn.throwIfAborted();
        attachedImageEvidence = renderAttachedImageEvidence(visual) || undefined;
        logger.info('Channel attached-image perception completed', {
          channelType: channel.type,
          sessionHash: hashForLog(sessionKey),
          messageHash: hashForLog(message.id),
          imageCount: visual.imageCount,
          status: visual.status,
          model: visual.model,
          reason: visual.reason,
        });
      }

      if (companionConversation && !useCompanionProfile) {
        cognitiveTurn = await getChannelCognitivePort().begin({
          channelType: channel.type,
          sessionKey,
          messageId: message.id,
          content: message.content,
          egress: effectiveRuntime.egress,
        });
        turn.throwIfAborted();
      }

      const agentInput = companionPhotos
        ? companionPhotos.userText
        : attachedImageEvidence
          ? `${message.content}\n\n${attachedImageEvidence}\n\n` +
            'Réponds à la demande en t’appuyant sur cette fiche visuelle. Distingue les faits visibles des incertitudes.'
          : imageAttachmentCount > 0
            ? `${message.content}\n\nL’analyse des images jointes a échoué. Dis-le honnêtement et demande un nouvel envoi net si nécessaire.`
            : message.content;
      let transientConversationContext: string | undefined;
      let preparedConversation: PreparedConversationTurn | undefined;
      let companionConversationHistory: ConversationTurn[] = [];
      let companionFreshEvidence: string | undefined;
      let prefetchedGroundedFallback: string | undefined;
      let prefetchedDirectResponse: string | undefined;
      if (companionConversation) {
        const [conversation, prefetchedContext, prefetchEngine] = await Promise.all([
          import('../../conversation/conversation-orchestrator.js'),
          import('../../conversation/prefetched-turn-context.js'),
          import('../../companion/prefetch-engine.js'),
        ]);
        const history: ConversationTurn[] = sharedConversationHistory.length
          ? sharedConversationHistory.slice(-12)
          : useCompanionProfile
            ? (companionChannelHistories.get(sessionKey) ?? []).slice(-12)
            : (agent
                ?.getChatHistory()
                .filter((entry) => entry.type === 'user' || entry.type === 'assistant')
                .slice(-12)
                .map((entry) => {
                  const content = String(entry.content ?? '')
                    .replace(/<companion_turn>[\s\S]*?<\/companion_turn>\s*/g, '')
                    .replace(/^Message de l'utilisateur\s*:\s*/i, '')
                    .trim();
                  return {
                    role: entry.type === 'user' ? ('user' as const) : ('assistant' as const),
                    content,
                  };
                })
                .filter((entry) => entry.content) ?? []);
        companionConversationHistory = history;
        const freshContext = process.env.CODEBUDDY_PREFETCH === 'false'
          ? null
          : prefetchedContext.resolvePrefetchedTurnContextForConversation(
              message.content,
              history,
              { allowStale: true },
            );
        if (
          process.env.CODEBUDDY_PREFETCH !== 'false' &&
          (freshContext?.freshness === 'stale' ||
            (!freshContext && prefetchedContext.isPrefetchedTurnRequest(message.content)))
        ) {
          void prefetchEngine.runPrefetchCycle().catch(() => undefined);
        }
        companionFreshEvidence =
          prefetchedContext.semanticReviewEvidenceFromPrefetch(freshContext);
        companionFreshEvidence = [companionFreshEvidence, attachedImageEvidence]
          .filter((part): part is string => Boolean(part?.trim()))
          .join('\n\n') || undefined;
        prefetchedGroundedFallback = freshContext
          ? freshContext.text.trim() || freshContext.speech.trim() || undefined
          : undefined;
        if (
          freshContext &&
          prefetchedContext.shouldUsePrefetchedAnswerDirectly(
            message.content,
            freshContext,
          )
        ) {
          prefetchedDirectResponse = prefetchedGroundedFallback;
        }
        preparedConversation = conversation.prepareConversationTurn(message.content, history, {
          ...(sharedRelationshipContext
            ? { relationshipContext: sharedRelationshipContext }
            : {}),
          ...(freshContext ? { freshContext: freshContext.promptGuidance } : {}),
        });
        transientConversationContext = [
          preparedConversation.systemGuidance,
          cognitiveTurn?.turnContext,
          cognitiveTurn?.evidence,
        ].filter((part): part is string => Boolean(part?.trim())).join('\n\n') || undefined;
      }

      const semanticReviewProfile = isRuntimeEvidenceVerificationRequest(message.content)
        ? ('factual_analytical' as const)
        : undefined;
      const semanticReviewPlanned =
        !useCompanionProfile &&
        companionConversation &&
        !prefetchedDirectResponse &&
        preparedConversation !== undefined &&
        shouldRunSemanticResponseGate({
          plan: preparedConversation.plan,
          ...(semanticReviewProfile ? { profile: semanticReviewProfile } : {}),
        }) &&
        deriveArgumentObligations(preparedConversation.plan, message.content).length > 0;
      if (semanticReviewPlanned && agent) {
        const snapshotAgent = agent;
        snapshotAgent.suspendTranscriptSnapshots();
        let released = false;
        releaseTranscriptSnapshotHold = () => {
          if (released) return;
          released = true;
          if (channelAgentCache.get(sessionKey)?.agent === snapshotAgent) {
            snapshotAgent.resumeTranscriptSnapshots();
          }
        };
      }

      // From this point onward the cached agent may contain a user turn or an
      // assistant draft. Any later exception (including a rejected transport
      // promise) must discard that private state unless delivery and
      // persistence complete normally.
      generativeSessionKey = sessionKey;
      generativeTurnEngaged = Boolean(agent);
      let response = '';
      let rawAgentFailure = false;
      let hasGeneratedResponse = false;
      let successfulLisaSelfieToolResult = false;
      let shouldPersistChannelSession = Boolean(agent);
      let telegramWidget: { widgetHtml?: string; data?: unknown } | undefined;
      let companionSpeech: { text: string; spoken?: string } | undefined;
      let companionMediaResult: import('../../channels/companion-channel-turn.js').CompanionChannelMedia[] | undefined;
      let companionHistorySuffix: string | undefined;
      if (prefetchedDirectResponse) {
        response = prefetchedDirectResponse;
        if (agent && !agent.recordTrustedExternalConversationTurn(agentInput, response)) {
          throw new Error('trusted prefetched turn could not be recorded');
        }
        logger.info('Channel served trusted prefetched companion response directly', {
          channelType: channel.type,
          sessionHash: hashForLog(sessionKey),
          messageHash: hashForLog(message.id),
          responseLength: response.length,
        });
      } else if (useCompanionProfile) {
        turn.phase('generation');
        const hasSharedPhotos = (companionPhotos?.photos.length ?? 0) > 0;
        const prompt = await assembleCompanionChannelPrompt({
          userText: agentInput,
          history: companionConversationHistory.length
            ? companionConversationHistory
            : companionChannelHistories.get(sessionKey),
          ...(hasSharedPhotos && companionPhotos
            ? { extraSystem: companionPhotos.guidance }
            : {}),
        });
        let companionMessages = prompt.messages;
        if (hasSharedPhotos && companionPhotos?.mode === 'cloud') {
          const { attachPhotoParts } = await import('../../companion/companion-photo.js');
          companionMessages = attachPhotoParts(
            prompt.messages as unknown as Array<{ role: string; content?: unknown }>,
            companionPhotos.photos,
          ) as typeof prompt.messages;
        }
        logger.info('Companion channel profile prompt', {
          channelType: channel.type,
          sessionHash: hashForLog(sessionKey),
          tokenEstimate: prompt.tokenEstimate,
          messageCount: prompt.messages.length,
          sharedPhotos: companionPhotos?.photos.length ?? 0,
        });
        try {
          let companionIdentity: import('../../companion/companion-identity.js').CompanionIdentity | undefined;
          if (channel.type === 'telegram') {
            const { resolveCompanionIdentity } = await import('../../companion/companion-identity.js');
            const telegramChannel = channel as unknown as { config?: { allowedUsers?: string[] } };
            companionIdentity = resolveCompanionIdentity({
              channel: 'telegram',
              chatId: message.channel.id,
              isGroup: message.channel.isGroup || message.channel.isDM === false,
              senderId: message.sender?.id,
              senderUsername: message.sender?.username,
              allowedUsers: telegramChannel.config?.allowedUsers ?? [],
              env: process.env,
            });
          }
          const generated = await runCompanionChannelTurn({
            confirmationService: (await import('../../utils/confirmation-service.js')).ConfirmationService.getInstance(),
            apiKey: effectiveRuntime.apiKey,
            baseUrl: effectiveRuntime.baseUrl,
            model: effectiveRuntime.model,
            messages: companionMessages,
            signal: turn.signal,
            ...(companionIdentity ? { identity: companionIdentity } : {}),
            surface: channel.type,
            voiceInput: message.attachments?.some((item) => item.type === 'voice' || item.type === 'audio'),
            env: process.env,
          });
          turn.throwIfAborted();
          response = generated.text;
          companionSpeech = { text: generated.text, spoken: generated.spokenText };
          hasGeneratedResponse = response.trim() !== '';
          companionMediaResult = generated.media;
          companionHistorySuffix = generated.historySuffix;
          if (hasSharedPhotos && companionPhotos) {
            // The album write is deliberately after the reply: a full disk must
            // cost the memory, never the reaction.
            const { rememberSharedPhotos } = await import(
              '../../companion/shared-photo-memory.js'
            );
            const stored = await rememberSharedPhotos(companionPhotos.photos, {
              surface: 'telegram',
              caption: message.content,
            });
            logger.info('Companion shared photos filed', {
              channelType: channel.type,
              sessionHash: hashForLog(sessionKey),
              stored: stored.length,
            });
          }
        } catch (error) {
          turn.throwIfAborted();
          response = speakChannelProviderFailure(error, {
            copine: Boolean(process.env.CODEBUDDY_COMPANION_PERSONA),
          });
          logger.warn('Companion channel provider failure spoken to conversation', {
            channelType: channel.type,
            sessionHash: hashForLog(sessionKey),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        turn.phase('generation');
        if (isChannelStreamEditsEnabled()) {
          const target = createChannelStreamEditTarget(channel, message.channel.id, message.id);
          if (target && getChannelPolicy(channel.type).supportsEdits) {
            // Guarded conversations (relationship safety, semantic review,
            // companion limits) only release text after their checks, so the
            // preview shows an honest progress indicator, never raw text.
            streamEditor = new ChannelStreamEditor(target, {
              mode: companionConversation || useCompanionProfile || semanticReviewPlanned
                ? 'progress'
                : 'text',
            });
          }
        }
        if (channel.type === 'telegram' && process.env.CODEBUDDY_TELEGRAM_WIDGETS === 'true' && message.channel.isDM === true) {
          const { TelegramChannel } = await import('../../channels/telegram/client.js');
          if (channel instanceof TelegramChannel) {
            try {
              const { TelegramRunWidget } = await import('../../channels/telegram/widget-run.js');
              const initialCost = agent!.getSessionCost();
              runWidget = new TelegramRunWidget(channel, message.channel.id, channel.runTracker, () => agent!.getSessionCost() - initialCost);
              await runWidget.start();
            } catch { channel.warnWidgetFallback(); }
          }
        }
        const turnOptions = {
          // Inbound autonomy: transport-owned cancellation of the agent turn.
          ...(inboundGeneration ? { signal: turn.signal } : {}),
          surface: channel.type,
          ...(attachedImageEvidence || imageAttachmentCount > 0
            ? { introspectionText: message.content }
            : {}),
          ...(transientConversationContext
            ? {
                transientContext: transientConversationContext,
                relationshipSafety: companionConversation,
              }
            : {}),
        };
        let entries: ChatEntry[];
        // processUserMessageStream takes no AbortSignal: under inbound autonomy the
        // preview observes processUserMessage events so /stop still cancels the turn.
        if (streamEditor && !inboundGeneration) {
          const historyBefore = new Set(agent!.getChatHistory());
          const chunker = new StreamingChunker(channel.type, async (content) => {
            streamEditor!.observe({ type: 'content', content });
          }, { mode: 'char', chunkDelayMs: 0, maxTotalLength: 0, maxChunkSize: 0, stripCodeBlocks: false });
          for await (const event of agent!.processUserMessageStream(agentInput, turnOptions)) {
            turn.throwIfAborted();
            runWidget?.observe(event);
            if (event.type === 'content' && event.content) {
              if (isInternalStreamContent(event.content)) continue;
              await chunker.write(event.content);
            } else {
              streamEditor.observe(event);
            }
          }
          await chunker.flush();
          entries = agent!.getChatHistory().filter((entry) => !historyBefore.has(entry));
        } else {
          entries = await agent!.processUserMessage(agentInput, {
            ...turnOptions,
            ...((streamEditor || runWidget) ? { onEvent: (event: import('../../agent/types.js').StreamingChunk) => { streamEditor?.observe(event); runWidget?.observe(event); } } : {}),
          });
        }
        await runWidget?.finish('completed');
        successfulLisaSelfieToolResult = entries.some((entry) =>
          entry.type === 'tool_result' &&
          entry.toolResult?.success === true &&
          entry.toolCall?.function?.name === 'lisa_selfie'
        );
        turn.throwIfAborted();
        const lastEntry = entries[entries.length - 1];
        response = lastEntry ? String(lastEntry.content) : '';
        if (channel.type === 'telegram') {
          const { autoWidget } = await import('../../widgets/auto-widget.js');
          const widget = await autoWidget(
            response,
            entries
              .filter((entry) => entry.type === 'tool_result')
              .map((entry) => entry.toolResult ?? { output: entry.content }),
          );
          if (widget.widgetHtml || widget.candidate) {
            telegramWidget = {
              ...(widget.widgetHtml ? { widgetHtml: widget.widgetHtml } : {}),
              ...(widget.candidate?.kind === 'payload' ? { data: widget.candidate.data } : {}),
            };
          }
        }
        rawAgentFailure = isAgentFailureResponse(response);
        hasGeneratedResponse = response.trim() !== '' && !rawAgentFailure;
      }
      if (hasGeneratedResponse) {
        response = prependUserFacingFailoverNotice(response, `channel:${channel.type}`);
      }
      if (!response.trim() || rawAgentFailure) {
        const { conversationFailureReply } = await import(
          '../../conversation/conversation-orchestrator.js'
        );
        const replacement =
          prefetchedGroundedFallback ??
          (rawAgentFailure
            ? speakChannelProviderFailure(response, {
                copine: Boolean(process.env.CODEBUDDY_COMPANION_PERSONA),
              })
            : conversationFailureReply(
                message.content,
                companionConversationHistory,
              ));
        if (prefetchedGroundedFallback) {
          logger.info('Channel provider failure recovered from prefetched companion context', {
            channelType: channel.type,
            sessionHash: hashForLog(sessionKey),
          });
        }
        if (rawAgentFailure) {
          if (agent && !agent.replaceLastAssistantResponse(response, replacement)) {
            evictChannelAgent(sessionKey, true);
            shouldPersistChannelSession = false;
            logger.error('Channel provider failure rewrite missed agent history', {
              channelType: channel.type,
              sessionHash: hashForLog(sessionKey),
            });
          }
          logger.warn('Channel provider failure spoken to conversation', {
            channelType: channel.type,
            sessionHash: hashForLog(sessionKey),
          });
        }
        response = replacement;
      }
      const semanticReviewEligible =
        semanticReviewPlanned &&
        hasGeneratedResponse &&
        !successfulLisaSelfieToolResult &&
        preparedConversation !== undefined;
      // The semantic reviewer may resolve to a different provider/egress than
      // the main model. Cognitive evidence was projected for the main route,
      // so it cannot cross this second model boundary without a new projection.
      const semanticEvidence = companionFreshEvidence?.trim() || undefined;
      if (semanticReviewEligible && preparedConversation) {
        turn.phase('review');
        try {
          const { reviewSemanticResponse } = await import(
            '../../conversation/semantic-response-runtime.js'
          );
          const unreviewedResponse = response;
          const reviewed = await reviewSemanticResponse({
            request: message.content,
            draft: unreviewedResponse,
            plan: preparedConversation.plan,
            ...(semanticReviewProfile ? { profile: semanticReviewProfile } : {}),
            history: companionConversationHistory,
            ...(semanticEvidence ? { evidence: semanticEvidence } : {}),
            mainProvider: {
              apiKey: effectiveRuntime.apiKey,
              baseURL: effectiveRuntime.baseUrl,
              model: effectiveRuntime.model,
            },
          });
          turn.throwIfAborted();
          const rejectedFreshGrounding =
            reviewed.outcome === 'fail_open' &&
            (reviewed.audit?.issueCodes.includes('ungrounded_fresh_claim') === true ||
              reviewed.verificationAudit?.issueCodes.includes('ungrounded_fresh_claim') === true);
          const groundedRecovery = rejectedFreshGrounding
            ? prefetchedGroundedFallback ??
              "Je n’ai pas réussi à vérifier cette information fraîche avec une source exploitable. " +
              'Je préfère ne pas l’inventer ; redemande-moi dans un instant.'
            : undefined;
          response = groundedRecovery ?? (reviewed.response.trim() || unreviewedResponse);
          if (response !== unreviewedResponse) {
            if (agent && !agent.replaceLastAssistantResponse(unreviewedResponse, response)) {
              // Delivery may continue with the reviewed text, but an agent
              // containing the rejected draft can neither be cached nor saved.
              evictChannelAgent(sessionKey, true);
              shouldPersistChannelSession = false;
              logger.error('Companion semantic rewrite missed agent history', {
                channelType: channel.type,
                sessionHash: hashForLog(sessionKey),
              });
            }
          }
          if (groundedRecovery) {
            logger.warn('Companion rejected ungrounded fresh response before delivery', {
              channelType: channel.type,
              sessionHash: hashForLog(sessionKey),
              recovery: prefetchedGroundedFallback ? 'prefetched_evidence' : 'honest_retry',
            });
          }
          logger.info('Companion semantic response gate completed', {
            channelType: channel.type,
            sessionHash: hashForLog(sessionKey),
            outcome: reviewed.outcome,
            reason: reviewed.reason,
            revisionAttempts: reviewed.revisionAttempts,
            issueCodes: reviewed.audit?.issueCodes ?? [],
            lowDimensions: reviewed.audit?.lowDimensions ?? [],
          });
        } catch (error) {
          // The shared runtime is fail-open; retain that property if module
          // loading itself is unavailable in an older packaged installation.
          logger.warn('Companion semantic response gate unavailable', {
            channelType: channel.type,
            sessionHash: hashForLog(sessionKey),
            errorType: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
      if ((companionConversation || useCompanionProfile) && response.trim()) {
        const { guardRelationshipReply } = await import(
          '../../conversation/relationship-safety.js'
        );
        const guarded = guardRelationshipReply(response);
        const unguardedResponse = response;
        response = guarded.response;
        try {
          const { applyLimitsContract } = await import('../../companion/reply-augment.js');
          response = applyLimitsContract(response, { heard: message.content }).text;
        } catch {
          /* limits contract is optional */
        }
        try {
          const { rememberSaid } = await import('../../companion/recent-said.js');
          rememberSaid(response, 'telegram');
        } catch {
          /* recent-said is optional */
        }
        if (guarded.intervened) {
          if (agent && !agent.replaceLastAssistantResponse(unguardedResponse, response)) {
            // Never retain a response that the delivery gate rejected. A cold
            // agent will restore the safe persisted transcript on the next turn.
            evictChannelAgent(sessionKey, true);
            shouldPersistChannelSession = false;
            logger.error('Companion relationship safety rewrite missed agent history', {
              channelType: channel.type,
              sessionHash: hashForLog(sessionKey),
            });
          }
          logger.warn('Companion relationship safety gate intervened on channel reply', {
            channelType: channel.type,
            sessionHash: hashForLog(sessionKey),
            issues: guarded.issues,
          });
        }
      }
      response = secretBoundary(response);
      let queuedDelivery = 0;
      let deliveryMode = response.trim() ? 'native' : 'fallback';
      let deliveredChunks = 0;
      let delivered = false;
      let deliveredAssistantContent = '';
      // With a stream preview, the first plain reply to the message becomes
      // the final edit of that preview; anything else (photo, widget, empty
      // text) or a refused edit removes it and sends exactly as before.
      const sendReply = async (
        outbound: Parameters<typeof channel.send>[0],
      ): ReturnType<typeof channel.send> => {
        const editor = streamEditor;
        if (editor && !streamEditorSettled) {
          streamEditorSettled = true;
          const editable =
            outbound.replyTo === message.id &&
            !outbound.attachments?.length &&
            outbound.channelData === undefined &&
            outbound.content.trim().length > 0;
          if (editable) {
            const committed = await editor.commit(outbound.content, outbound.parseMode);
            if (committed) return committed;
          } else {
            await editor.discard();
          }
        }
        const result = await channel.send(outbound);
        if (result?.queued) {
          queuedDelivery++;
          // Internally accepted for delivery: suppress the plain fallback, but
          // never commit it below as a reply the user has already received.
          return { ...result, success: true };
        }
        return result;
      };

      // 6. Deliver the reply. On Telegram, render the agent's markdown to the
      //    robust HTML subset (bold / code / tables / links) so it doesn't show
      //    raw; if Telegram rejects the HTML (success:false) fall back to plain
      //    text. Other channels keep native markdown (Discord/Slack render it).
      turn.throwIfAborted();
      turn.phase('delivery');
      deliveryState = 'started';
      if (channel.type === 'telegram' && response.trim() && companionMediaResult && companionMediaResult.length > 0) {
        const media = companionMediaResult[0];
        if (media) {
          const pathMod = await import('path');
          const ext = pathMod.extname(media.imagePath).slice(1) || 'png';
          const result = await sendReply({
            channelId: message.channel.id,
            content: response,
            replyTo: message.id,
            attachments: [
              {
                type: 'image',
                filePath: media.imagePath,
                fileName: pathMod.basename(media.imagePath),
                mimeType: ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`,
              },
            ],
          });
          delivered = result?.success === true;
          deliveredChunks = delivered ? 1 : 0;
          if (delivered) deliveredAssistantContent = response;
          if (delivered) deliveryMode = 'telegram-photo';
          else deliveryMode = 'failed';
        }
      } else if (channel.type === 'telegram' && response.trim() && telegramWidget) {
        const result = await sendReply({
          channelId: message.channel.id,
          content: response,
          parseMode: 'plain',
          replyTo: message.id,
          channelData: { telegram: telegramWidget },
        });
        delivered = result?.success === true;
        deliveredChunks = delivered ? 1 : 0;
        if (delivered) deliveredAssistantContent = response;
        if (delivered) deliveryMode = 'telegram-widget';
        else deliveryMode = 'failed';
      } else if (channel.type === 'telegram' && response.trim()) {
        const {
          renderTelegramHtml,
          renderPlain,
          telegramHtmlChunkToPlain,
        } = await import('../../rendering/index.js');
        const chunks = renderTelegramHtml(response);
        const acceptedChunks: string[] = [];
        let ok = chunks.length > 0;
        for (let i = 0; i < chunks.length; i++) {
          let res;
          try {
            res = await sendReply({
              channelId: message.channel.id,
              content: chunks[i]!,
              parseMode: 'html',
              replyTo: i === 0 ? message.id : undefined,
            });
          } catch (error) {
            logger.warn('Telegram HTML chunk transport rejected', {
              sessionHash: hashForLog(sessionKey),
              messageHash: hashForLog(message.id),
              chunk: i + 1,
              error: error instanceof Error ? error.message : String(error),
            });
            ok = false;
            break;
          }
          if (!res?.success) {
            ok = false;
            break;
          }
          deliveredChunks++;
          acceptedChunks.push(chunks[i]!);
        }
        if (!ok) {
          if (deliveredChunks === 0) {
            // First HTML chunk rejected: no user-visible prefix exists, so a
            // complete plain fallback is safe and cannot duplicate content.
            const fallback = await sendReply({
              channelId: message.channel.id,
              content: renderPlain(response),
              replyTo: message.id,
            });
            delivered = fallback?.success === true;
            deliveryMode = delivered ? 'plain-fallback' : 'failed';
            if (delivered) {
              deliveredChunks++;
              deliveredAssistantContent = response;
            }
          } else {
            // A later chunk failed. Re-sending the whole answer would repeat
            // every preceding chunk. Preserve only the prefix the person
            // actually saw; the generated full draft is still evicted below.
            delivered = false;
            deliveryMode = 'partial-failure';
            deliveredAssistantContent = acceptedChunks
              .map(telegramHtmlChunkToPlain)
              .filter(Boolean)
              .join('\n\n')
              .trim();
          }
        } else {
          deliveryMode = 'telegram-html';
          delivered = chunks.length > 0;
          if (delivered) deliveredAssistantContent = response;
        }
      } else {
        const result = await sendReply({
          channelId: message.channel.id,
          content: response,
          replyTo: message.id,
        });
        delivered = result?.success === true;
        deliveredChunks = delivered && response.trim() ? 1 : 0;
        if (delivered) deliveredAssistantContent = response;
        if (!delivered) deliveryMode = 'failed';
      }
      if (queuedDelivery) {
        delivered = false;
        deliveredChunks = Math.max(0, deliveredChunks - queuedDelivery);
        deliveredAssistantContent = '';
        deliveryMode = 'queued';
      }
      logger.info('Channel response delivered', {
        channelType: channel.type,
        sessionHash: hashForLog(sessionKey),
        botHash: hashForLog(botId),
        messageHash: hashForLog(message.id),
        responseLength: response.length,
        deliveryMode,
        deliveredChunks,
        delivered,
      });
      if (delivered) deliveryState = 'delivered';
      if (!delivered) {
        // The cached agent already contains the generated assistant turn. Drop
        // it and skip persistence so the next request cannot build on a reply
        // the user never received.
        evictChannelAgent(sessionKey, true);
        shouldPersistChannelSession = false;
        logger.warn('Channel response was not delivered; evicting transient agent state', {
          channelType: channel.type,
          sessionHash: hashForLog(sessionKey),
          messageHash: hashForLog(message.id),
        });
      }
      releaseTranscriptSnapshotHold?.();
      releaseTranscriptSnapshotHold = undefined;
      turn.phase('settlement');
      if (continuesVoiceConversation && deliveredAssistantContent) {
        const assistantClaim = await conversationBridge.claimChannelTurnDurably({
          role: 'assistant',
          content: deliveredAssistantContent,
          channel: channel.type,
          channelId: message.channel.id,
          ...(message.threadId ? { threadId: message.threadId } : {}),
          externalId: `${message.id}:assistant`,
        });
        turn.throwIfAborted();
        if (assistantClaim === 'failed') {
          logger.warn('Delivered channel turn could not be committed to shared continuity', {
            channelType: channel.type,
            sessionHash: hashForLog(sessionKey),
            messageHash: hashForLog(message.id),
          });
        }
      }

      if (cognitiveTurn) {
        // Remove ownership before awaiting: a post-delivery network failure is
        // a commit-uncertain state and must never fall through to release.
        const turnToSettle = cognitiveTurn;
        cognitiveTurn = null;
        try {
          if (delivered) {
            await turnToSettle.complete(deliveredAssistantContent);
          } else if (deliveredAssistantContent) {
            await turnToSettle.complete(deliveredAssistantContent, { cancelAfter: true });
          } else {
            await turnToSettle.fail();
          }
          turn.throwIfAborted();
        } catch (error) {
          logger.warn('Channel cognitive settlement uncertain', {
            channelType: channel.type,
            sessionHash: hashForLog(sessionKey),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // 7. If the user SPOKE (voice note), answer by voice too — mirror the
      //    modality. Best-effort: the text reply already landed, so a TTS/upload
      //    failure (or a channel without voice support) is a no-op, never fatal.
      const userSpoke = message.attachments?.some((a) => a.type === 'voice' || a.type === 'audio');
      const voiceChannel = channel as unknown as {
        sendVoiceReply?: (channelId: string, text: string) => Promise<void>;
      };
      if (
        delivered &&
        userSpoke &&
        response.trim() &&
        typeof voiceChannel.sendVoiceReply === 'function'
      ) {
        try {
          await voiceChannel.sendVoiceReply(message.channel.id,
            companionSpeech?.text === response && companionSpeech.spoken
              ? companionSpeech.spoken : renderOutput(response, 'spoken'));
        } catch (voiceErr) {
          logger.warn(
            `Voice reply skipped: ${voiceErr instanceof Error ? voiceErr.message : String(voiceErr)}`,
          );
        }
      }

      // 7b. Deliver image artifacts: if the reply names image paths that exist
      //     on disk (e.g. a chart the agent just generated), send them as photos.
      const imageChannel = channel as unknown as {
        sendImageFile?: (channelId: string, imagePath: string, caption?: string) => Promise<void>;
      };
      if (delivered && typeof imageChannel.sendImageFile === 'function') {
        const os = await import('node:os');
        const fsp = await import('node:fs/promises');
        const matches = response.match(/(?:~\/|\/)[\w./-]+\.(?:png|jpe?g|gif|webp)/gi) || [];
        const seen = new Set<string>();
        for (const raw of matches) {
          const p = raw.startsWith('~/') ? os.homedir() + raw.slice(1) : raw;
          if (seen.has(p) || seen.size >= 4) continue;
          seen.add(p);
          try {
            await fsp.access(p);
            await imageChannel.sendImageFile(message.channel.id, p);
          } catch {
            // path isn't a real/accessible image — skip
          }
        }
      }

      // 8. Persist the conversation so it survives a daemon restart / cache eviction.
      turn.throwIfAborted();
      turn.phase('persistence');
      if (useCompanionProfile && response.trim()) {
        const recordedResponse = companionHistorySuffix
          ? `${response}${companionHistorySuffix}`
          : response;
        rememberCompanionChannelTurn(sessionKey, message.content, recordedResponse);
      }
      if (shouldPersistChannelSession && agent) await persistChannelSession(agent, sessionKey);
      turn.throwIfAborted();
      if (delivered && agent) {
        const { getGoalManager } = await import('../../goals/goal-manager.js');
        if (getGoalManager(sessionKey).isActive()) {
          turn.phase('review');
          const { maybeContinueGoalAfterTurn } = await import('../../goals/goal-loop.js');
          goalOutcome = await maybeContinueGoalAfterTurn({
            client: agent.getClient(), sessionKey, lastResponse: deliveredAssistantContent, interrupted: false,
          });
          turn.throwIfAborted();
        }
      }
      }, {
        signal: inboundGeneration?.signal,
        ...(inboundGeneration && inboundScope ? { onFailure: async () => {
          evictChannelAgent(sessionKey, true);
          // Notify while this generation still owns delivery. /stop or timeout
          // may already have invalidated it; their notice remains the only one.
          try {
            if (!inboundGeneration!.signal.aborted) {
              const { conversationFailureReply } = await import('../../conversation/conversation-orchestrator.js');
              deliveryState = 'started';
              const notice = await channel.send({ channelId: message.channel.id, replyTo: message.id,
                content: secretBoundary(conversationFailureReply(message.content)) });
              if (notice?.success) deliveryState = 'delivered';
            }
          } catch { /* transport unavailable or generation superseded */ }
          finally { inboundControls?.invalidate(inboundScope!, inboundGeneration!); }
        } } : {}),
        ...(() => {
          const typing = channelTypingLifecycle(channel, message.channel.id);
          const wait = channelWaitNoticeLifecycle(
            channel,
            message.channel.id,
            message.id,
            () => streamEditor?.hasPreview === true,
          );
          return {
            onStart: () => {
              typing.onStart();
              wait.onStart();
            },
            onSettled: () => {
              wait.onSettled();
              typing.onSettled();
            },
          };
        })(),
        onTimeout: async () => {
          if (inboundScope && inboundGeneration) {
            // Invalidate and dispose BEFORE awaiting any remote settlement or
            // transport cleanup. A stuck backend must not keep this generation alive.
            const abandoned = cognitiveTurn as ChannelCognitiveTurn | null;
            cognitiveTurn = null;
            releaseTranscriptSnapshotHold?.();
            releaseTranscriptSnapshotHold = undefined;
            evictChannelAgent(sessionKey, true);
            let notice: Promise<unknown> | undefined;
            if (deliveryState === 'not_started' && !inboundGeneration.signal.aborted) {
              deliveryState = 'started';
              notice = channel.send({
                channelId: message.channel.id,
                content: speakChannelProviderFailure(new ChannelTurnTimeoutError(channelTurnTimeoutMs(), 'generation'), {
                  copine: Boolean(process.env.CODEBUDDY_COMPANION_PERSONA),
                }),
                replyTo: message.id,
              }).catch(() => undefined);
            }
            inboundControls?.invalidate(inboundScope, inboundGeneration);
            void abandoned?.fail().catch(() => undefined);
            await notice;
            return;
          }
          await (cognitiveTurn as ChannelCognitiveTurn | null)?.fail().catch(() => undefined);
          cognitiveTurn = null;
          releaseTranscriptSnapshotHold?.();
          releaseTranscriptSnapshotHold = undefined;
          if (generativeTurnEngaged && generativeSessionKey) {
            evictChannelAgent(generativeSessionKey, true);
          }
          if (deliveryState === 'not_started') {
            deliveryState = 'started';
            if (streamEditor && !streamEditorSettled) {
              streamEditorSettled = true;
              await streamEditor.discard().catch(() => undefined);
            }
            const result = await channel.send({
              channelId: message.channel.id,
              content: speakChannelProviderFailure(
                Object.assign(new Error('channel turn timed out after timeout during generation'), {
                  name: 'ChannelTurnTimeoutError',
                }),
                { copine: Boolean(process.env.CODEBUDDY_COMPANION_PERSONA) },
              ),
              replyTo: message.id,
            });
            if (result?.success) deliveryState = 'delivered';
          }
        },
        diagnostics: {
          channelType: channel.type,
          sessionHash: hashForLog(sessionKey),
          messageHash: hashForLog(message.id),
        },
      }));
      const continuation = goalOutcome as import('../../goals/goal-loop.js').GoalTurnOutcome | null;
      if (continuation) {
        const { getGoalManager } = await import('../../goals/goal-manager.js');
        if (goalEpoch === channelTurnEpochs.get(sessionKey)) {
          if (continuation.message) await channel.send({ channelId: message.channel.id, content: continuation.message });
          if (getGoalManager(sessionKey).isActive() && continuation.continuationPrompt) {
            await handleInbound({ ...message, id: `${message.id}:goal`, content: continuation.continuationPrompt, isCommand: false, contentType: 'text' }, channel);
          }
        }
      }
    } catch (err) {
      await runWidget?.finish(inboundGeneration?.signal.aborted ? 'cancelled' : 'failed').catch(() => undefined);
      // An invalidated task must never evict the next generation's agent or
      // emit a late failure reply. Its command/timeout already did cleanup.
      if (err instanceof InboundTurnCancelled || inboundGeneration?.signal.aborted) {
        void (cognitiveTurn as ChannelCognitiveTurn | null)?.fail().catch(() => undefined);
        cognitiveTurn = null;
        releaseTranscriptSnapshotHold?.();
        releaseTranscriptSnapshotHold = undefined;
        return;
      }
      await (cognitiveTurn as ChannelCognitiveTurn | null)?.fail().catch(() => undefined);
      cognitiveTurn = null;
      releaseTranscriptSnapshotHold?.();
      releaseTranscriptSnapshotHold = undefined;
      if (streamEditor && !streamEditorSettled && deliveryState === 'not_started') {
        // The preview never became the reply: remove it before the failure line.
        streamEditorSettled = true;
        await streamEditor.discard().catch(() => undefined);
      }
      if (generativeTurnEngaged && generativeSessionKey) {
        evictChannelAgent(generativeSessionKey, true);
      }
      if (err instanceof ChannelTurnCancelledError) return;
      const timedOut = err instanceof ChannelTurnTimeoutError;
      logger.error('Channel AI response failed', {
        error: err instanceof Error ? err.message : String(err),
        errorType: err instanceof Error ? err.name : 'unknown',
        deliveryState,
      });
      if (timedOut && deliveryState !== 'not_started') {
        // Delivery is either confirmed or transport-uncertain. Retrying here
        // could duplicate a late Telegram send, so only release the FIFO.
        return;
      }
      try {
        const { conversationFailureReply } = await import(
          '../../conversation/conversation-orchestrator.js'
        );
        const raw = err instanceof Error ? err.message : String(err);
        const spoken = timedOut || /sorry, i encountered an error/i.test(raw)
          ? speakChannelProviderFailure(err, {
              copine: Boolean(process.env.CODEBUDDY_COMPANION_PERSONA),
            })
          : conversationFailureReply(message.content);
        await channel.send({
          channelId: message.channel.id,
          content: spoken,
          replyTo: message.id,
        });
      } catch {
        /* delivery itself is unavailable; the error is already logged */
      }
      if (inboundScope && inboundGeneration) inboundControls?.invalidate(inboundScope, inboundGeneration);
    } finally {
      await runWidget?.finish('cancelled').catch(() => undefined);
      // A turn that ended before delivery (early return) must not leave a preview behind.
      if (streamEditor && !streamEditorSettled) {
        streamEditorSettled = true;
        await streamEditor.discard().catch(() => undefined);
      }
    }
  };
  manager.onMessage(inboundAIHandler);
}

export async function instantiateChannel(configEntry: ChannelConfigEntry): Promise<import('../../channels/index.js').BaseChannel | null> {
  // Resolve the auth token BEFORE building the channel config so every branch
  // below sees the effective token. Priority: an explicit literal `token` wins
  // (full backwards compat), otherwise fall back to the encrypted secret the
  // Cowork GUI stores under `channel:<type>:token`, otherwise no token. Never
  // throws, never logs the secret. See src/channels/resolve-channel-secret.ts.
  const config: ChannelConfigEntry = {
    ...configEntry,
    token: resolveChannelSecret(configEntry.type, configEntry),
  };
  const opts = config.options ?? {};
  const channelConfig = {
    type: config.type as import('../../channels/index.js').ChannelType,
    enabled: config.enabled,
    token: config.token,
    webhookUrl: config.webhookUrl,
    allowedUsers: config.allowedUsers,
    allowedChannels: config.allowedChannels,
    options: opts,
  };

  const optsAllowlist = Array.isArray(opts.allowedUsers)
    ? opts.allowedUsers.filter((item): item is string => typeof item === 'string')
    : undefined;
  const inboundAllowlist = {
    allowedUsers: config.allowedUsers ?? optsAllowlist,
    allowedChannels: config.allowedChannels,
  };

  switch (config.type) {
    case 'telegram': {
      const { TelegramChannel } = await import('../../channels/telegram/index.js');
      // Multi-bot persona: the token prefix is the bot id. Register this bot's
      // model + appended system prompt (from channels.json `options`) so the
      // agent built for its messages takes on that persona.
      const tgBotId = (config.token || '').split(':')[0];
      const tgOpts = opts as { name?: string; systemPrompt?: string; model?: string };
      if (tgBotId) {
        registerChannelBotPersona(tgBotId, {
          name: tgOpts.name,
          systemPrompt: tgOpts.systemPrompt,
          model: tgOpts.model,
        });
      }
      // TelegramChannel reads `config.token` (client.ts) — pass `token`, not
      // `botToken`, or it throws "Telegram bot token is required" and the
      // channel never starts from channels.json / server intake.
      // Root `allowedUsers` used to be dropped here (only `...opts` was passed).
      return new TelegramChannel({
        ...channelConfig,
        token: config.token || '',
        ...opts,
        ...inboundAllowlist,
      } as unknown as import('../../channels/index.js').TelegramConfig);
    }
    case 'discord': {
      const { DiscordChannel } = await import('../../channels/discord/index.js');
      return new DiscordChannel({
        ...channelConfig,
        token: config.token || '',
        ...opts,
        ...inboundAllowlist,
      } as unknown as import('../../channels/index.js').DiscordConfig);
    }
    case 'slack': {
      const { SlackChannel } = await import('../../channels/slack/index.js');
      return new SlackChannel({
        ...channelConfig,
        token: config.token || '',
        botToken: config.token || '',
        ...opts,
        ...inboundAllowlist,
      } as unknown as import('../../channels/index.js').SlackConfig);
    }
    case 'whatsapp': {
      const { WhatsAppChannel } = await import('../../channels/whatsapp/index.js');
      return new WhatsAppChannel({
        ...channelConfig,
        type: 'whatsapp',
        phoneNumber: typeof opts.phoneNumber === 'string' ? opts.phoneNumber : undefined,
        sessionDataPath: typeof opts.sessionDataPath === 'string' ? opts.sessionDataPath : undefined,
        qrTimeout: typeof opts.qrTimeout === 'number' ? opts.qrTimeout : undefined,
        printQrInTerminal: typeof opts.printQrInTerminal === 'boolean' ? opts.printQrInTerminal : undefined,
        browserName: typeof opts.browserName === 'string' ? opts.browserName : undefined,
        markOnlineOnConnect: typeof opts.markOnlineOnConnect === 'boolean' ? opts.markOnlineOnConnect : undefined,
      } as import('../../channels/index.js').WhatsAppConfig);
    }
    case 'signal': {
      const { SignalChannel } = await import('../../channels/signal/index.js');
      return new SignalChannel({
        ...channelConfig,
        type: 'signal',
        phoneNumber: String(opts.phoneNumber ?? ''),
        apiUrl: typeof opts.apiUrl === 'string' ? opts.apiUrl : undefined,
        pollInterval: typeof opts.pollInterval === 'number' ? opts.pollInterval : undefined,
        trustAllIdentities: typeof opts.trustAllIdentities === 'boolean' ? opts.trustAllIdentities : undefined,
      } as import('../../channels/index.js').SignalConfig);
    }
    case 'matrix': {
      const { MatrixChannel } = await import('../../channels/matrix/index.js');
      return new MatrixChannel({
        ...channelConfig,
        type: 'matrix',
        homeserverUrl: String(opts.homeserverUrl ?? ''),
        userId: String(opts.userId ?? ''),
        accessToken: String(config.token ?? opts.accessToken ?? ''),
        deviceId: typeof opts.deviceId === 'string' ? opts.deviceId : undefined,
        autoJoin: typeof opts.autoJoin === 'boolean' ? opts.autoJoin : undefined,
        initialRooms: Array.isArray(opts.initialRooms)
          ? opts.initialRooms.filter((v): v is string => typeof v === 'string')
          : undefined,
        storePath: typeof opts.storePath === 'string' ? opts.storePath : undefined,
        enableEncryption: typeof opts.enableEncryption === 'boolean' ? opts.enableEncryption : undefined,
      } as import('../../channels/index.js').MatrixConfig);
    }
    case 'google-chat': {
      const { GoogleChatChannel } = await import('../../channels/google-chat/index.js');
      return new GoogleChatChannel({
        ...channelConfig,
        type: 'google-chat',
        serviceAccountPath: String(opts.serviceAccountPath ?? ''),
        spaceId: typeof opts.spaceId === 'string' ? opts.spaceId : undefined,
        verificationToken: typeof opts.verificationToken === 'string' ? opts.verificationToken : undefined,
        projectNumber: typeof opts.projectNumber === 'string' ? opts.projectNumber : undefined,
      } as import('../../channels/index.js').GoogleChatConfig);
    }
    case 'teams': {
      const { TeamsChannel } = await import('../../channels/teams/index.js');
      return new TeamsChannel({
        ...channelConfig,
        type: 'teams',
        appId: String(opts.appId ?? ''),
        appPassword: String(config.token ?? opts.appPassword ?? ''),
        tenantId: typeof opts.tenantId === 'string' ? opts.tenantId : undefined,
        oauthAuthority: typeof opts.oauthAuthority === 'string' ? opts.oauthAuthority : undefined,
      } as import('../../channels/index.js').TeamsConfig);
    }
    case 'webchat': {
      const { WebChatChannel } = await import('../../channels/webchat/index.js');
      return new WebChatChannel({
        ...opts,
        options: opts,
        ...inboundAllowlist,
      } as unknown as import('../../channels/index.js').WebChatConfig);
    }
    case 'dingtalk': {
      const { DingTalkChannel } = await import('../../channels/dingtalk/index.js');
      return new DingTalkChannel({
        ...channelConfig,
        accessToken: typeof opts.accessToken === 'string' ? opts.accessToken : config.token,
        secret: typeof opts.secret === 'string' ? opts.secret : undefined,
        msgType: opts.msgType === 'markdown' ? 'markdown' : opts.msgType === 'text' ? 'text' : undefined,
        title: typeof opts.title === 'string' ? opts.title : undefined,
        atMobiles: Array.isArray(opts.atMobiles)
          ? opts.atMobiles.filter((value): value is string => typeof value === 'string')
          : undefined,
        atUserIds: Array.isArray(opts.atUserIds)
          ? opts.atUserIds.filter((value): value is string => typeof value === 'string')
          : undefined,
        isAtAll: typeof opts.isAtAll === 'boolean' ? opts.isAtAll : undefined,
      } as import('../../channels/index.js').DingTalkChannelConfig);
    }
    case 'wecom': {
      const { WeComChannel } = await import('../../channels/wecom/index.js');
      return new WeComChannel({
        ...channelConfig,
        key: typeof opts.key === 'string' ? opts.key : config.token,
        msgType: opts.msgType === 'markdown' ? 'markdown' : opts.msgType === 'text' ? 'text' : undefined,
        mentionedList: Array.isArray(opts.mentionedList)
          ? opts.mentionedList.filter((value): value is string => typeof value === 'string')
          : undefined,
        mentionedMobileList: Array.isArray(opts.mentionedMobileList)
          ? opts.mentionedMobileList.filter((value): value is string => typeof value === 'string')
          : undefined,
      } as import('../../channels/index.js').WeComChannelConfig);
    }
    case 'weixin': {
      const { WeixinChannel } = await import('../../channels/weixin/index.js');
      return new WeixinChannel({
        ...channelConfig,
        accessToken: typeof opts.accessToken === 'string' ? opts.accessToken : config.token,
        apiBaseUrl: typeof opts.apiBaseUrl === 'string' ? opts.apiBaseUrl : undefined,
        kfAccount: typeof opts.kfAccount === 'string' ? opts.kfAccount : undefined,
      } as import('../../channels/index.js').WeixinChannelConfig);
    }
    case 'qq': {
      const { QQChannel } = await import('../../channels/qq/index.js');
      return new QQChannel({
        ...channelConfig,
        baseUrl: typeof opts.baseUrl === 'string' ? opts.baseUrl : config.webhookUrl,
        accessToken: typeof opts.accessToken === 'string' ? opts.accessToken : config.token,
        defaultMessageType: opts.defaultMessageType === 'group' ? 'group' : opts.defaultMessageType === 'private' ? 'private' : undefined,
        autoEscape: typeof opts.autoEscape === 'boolean' ? opts.autoEscape : undefined,
      } as import('../../channels/index.js').QQChannelConfig);
    }
    case 'line': {
      const { LINEChannel } = await import('../../channels/line/index.js');
      return new LINEChannel({
        ...channelConfig,
        channelAccessToken: String(opts.channelAccessToken ?? config.token ?? ''),
        channelSecret: String(opts.channelSecret ?? ''),
        port: typeof opts.port === 'number' ? opts.port : undefined,
      } as import('../../channels/index.js').LINEChannelConfig);
    }
    case 'nostr': {
      const { NostrChannel } = await import('../../channels/nostr/index.js');
      return new NostrChannel({
        ...channelConfig,
        privateKey: typeof opts.privateKey === 'string' ? opts.privateKey : config.token,
        relays: Array.isArray(opts.relays) ? opts.relays.filter((v): v is string => typeof v === 'string') : [],
      } as import('../../channels/index.js').NostrChannelConfig);
    }
    case 'zalo': {
      const { ZaloChannel } = await import('../../channels/zalo/index.js');
      return new ZaloChannel({
        ...channelConfig,
        appId: String(opts.appId ?? ''),
        secretKey: String(opts.secretKey ?? config.token ?? ''),
        mode: opts.mode === 'personal' ? 'personal' : 'bot',
      } as import('../../channels/index.js').ZaloChannelConfig);
    }
    case 'mattermost': {
      const { MattermostChannel } = await import('../../channels/mattermost/index.js');
      return new MattermostChannel({
        ...channelConfig,
        url: String(opts.url ?? ''),
        token: String(config.token ?? opts.token ?? ''),
        teamId: typeof opts.teamId === 'string' ? opts.teamId : undefined,
      } as import('../../channels/index.js').MattermostChannelConfig);
    }
    case 'nextcloud-talk': {
      const { NextcloudTalkChannel } = await import('../../channels/nextcloud-talk/index.js');
      return new NextcloudTalkChannel({
        ...channelConfig,
        url: String(opts.url ?? ''),
        username: String(opts.username ?? ''),
        password: String(opts.password ?? ''),
      } as import('../../channels/index.js').NextcloudTalkChannelConfig);
    }
    case 'twilio-voice': {
      const { TwilioVoiceChannel } = await import('../../channels/twilio-voice/index.js');
      return new TwilioVoiceChannel({
        ...channelConfig,
        accountSid: String(opts.accountSid ?? ''),
        authToken: String(opts.authToken ?? config.token ?? ''),
        phoneNumber: String(opts.phoneNumber ?? ''),
        webhookUrl: typeof opts.webhookUrl === 'string' ? opts.webhookUrl : config.webhookUrl,
      } as import('../../channels/index.js').TwilioVoiceChannelConfig);
    }
    case 'imessage': {
      const { IMessageChannel } = await import('../../channels/imessage/index.js');
      return new IMessageChannel({
        ...channelConfig,
        serverUrl: String(opts.serverUrl ?? 'http://localhost'),
        password: String(opts.password ?? config.token ?? ''),
        port: typeof opts.port === 'number' ? opts.port : undefined,
        pollingInterval: typeof opts.pollingInterval === 'number' ? opts.pollingInterval : undefined,
        maxRetries: typeof opts.maxRetries === 'number' ? opts.maxRetries : undefined,
        retryDelay: typeof opts.retryDelay === 'number' ? opts.retryDelay : undefined,
      } as import('../../channels/index.js').IMessageChannelConfig);
    }
    case 'irc': {
      const { IRCChannel } = await import('../../channels/irc/index.js');
      return new IRCChannel({
        ...channelConfig,
        server: String(opts.server ?? ''),
        nick: String(opts.nick ?? 'CodeBuddy'),
        channels: Array.isArray(opts.channels) ? opts.channels.filter((value): value is string => typeof value === 'string') : [],
        ...(typeof opts.port === 'number' ? { port: opts.port } : {}),
        ...(typeof opts.useTLS === 'boolean' ? { useTLS: opts.useTLS } : {}),
        ...(config.token ? { password: config.token } : {}),
      });
    }
    case 'feishu': {
      const { FeishuChannel } = await import('../../channels/feishu/index.js');
      return new FeishuChannel({
        ...channelConfig,
        appId: String(opts.appId ?? ''),
        appSecret: String(config.token ?? opts.appSecret ?? ''),
        verificationToken: typeof opts.verificationToken === 'string' ? opts.verificationToken : undefined,
        encryptKey: typeof opts.encryptKey === 'string' ? opts.encryptKey : undefined,
      });
    }
    case 'ntfy': {
      const { NtfyChannel } = await import('../../channels/ntfy/index.js');
      return new NtfyChannel({
        ...channelConfig,
        serverUrl: typeof opts.serverUrl === 'string'
          ? opts.serverUrl
          : typeof opts.url === 'string'
            ? opts.url
            : config.webhookUrl,
        token: typeof opts.token === 'string' ? opts.token : config.token,
        topic: typeof opts.topic === 'string' ? opts.topic : undefined,
        title: typeof opts.title === 'string' ? opts.title : undefined,
        priority: typeof opts.priority === 'string' || typeof opts.priority === 'number' ? opts.priority : undefined,
        tags: Array.isArray(opts.tags)
          ? opts.tags.filter((value): value is string => typeof value === 'string')
          : typeof opts.tags === 'string'
            ? opts.tags
            : undefined,
      } as import('../../channels/index.js').NtfyChannelConfig);
    }
    default: {
      throw new Error(`Unsupported channel type: ${config.type}`);
    }
  }
}
