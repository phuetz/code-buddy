import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import {
  appendFile,
  chmod,
  mkdir,
  open,
  readFile,
  stat,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { ChannelType, ContentType } from '../channels/core.js';
import { getChannelManager } from '../channels/core.js';
import { resolveUserName } from '../companion/user-name.js';
import { journalLockState, tryJournalLock } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import { writeFileAtomic, writeFileAtomicSync } from '../utils/atomic-write.js';
import {
  resolvePrefetchedTurnContextForConversation,
  type PrefetchedTurnContext,
} from './prefetched-turn-context.js';
import {
  reduceSharedRelationshipState,
  renderSharedRelationshipContext,
  type SharedRelationshipSnapshot,
} from './shared-relationship-state.js';
import type { ConversationTurn } from './types.js';

export type ConversationOrigin = 'voice' | 'channel' | 'cowork';

export interface CrossChannelTarget {
  channel: ChannelType;
  channelId: string;
  threadId?: string;
}

export interface CrossChannelConversationEvent extends ConversationTurn {
  id: string;
  conversationId: string;
  origin: ConversationOrigin;
  timestamp: string;
  /** A recovered inbound line has not yet been claimed by a message handler. */
  awaitingRetry?: boolean;
  externalId?: string;
  channel?: ChannelType;
  channelId?: string;
  threadId?: string;
}

export interface CrossChannelChannelTurnInput {
  role: ConversationTurn['role'];
  content: string;
  channel: ChannelType;
  channelId: string;
  threadId?: string;
  externalId?: string;
}

export type DurableTurnClaim = 'committed' | 'duplicate' | 'failed';

export interface CrossChannelBridgeConfig {
  enabled: boolean;
  companionName: string;
  conversationId: string;
  target?: CrossChannelTarget;
  mirrorVoice: boolean;
  coworkEnabled: boolean;
  mirrorCowork: boolean;
  coworkHistoryTurns: number;
  persist: boolean;
  historyPath: string;
  maxEvents: number;
  /** On-disk privacy bound; compaction keeps at most `maxEvents` valid events. */
  maxHistoryBytes?: number;
}

export interface CrossChannelBridgeDependencies {
  deliver?: (
    target: CrossChannelTarget,
    content: string,
    contentType: ContentType
  ) => Promise<boolean>;
  now?: () => Date;
  createId?: () => string;
  voiceMirrorContent?: (
    event: CrossChannelConversationEvent,
    history: CrossChannelConversationEvent[],
  ) => string;
}

const CHANNEL_TYPES = new Set<ChannelType>([
  'telegram',
  'discord',
  'slack',
  'whatsapp',
  'signal',
  'matrix',
  'google-chat',
  'teams',
  'webchat',
  'dingtalk',
  'wecom',
  'weixin',
  'qq',
  'line',
  'nostr',
  'zalo',
  'mattermost',
  'nextcloud-talk',
  'twilio-voice',
  'imessage',
  'irc',
  'feishu',
  'synology-chat',
  'ntfy',
  'twitch',
  'tlon',
  'gmail',
  'cli',
  'web',
  'api',
]);

function envTrue(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(value);
}

function safeFileName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'lisa';
}

export function resolveCrossChannelBridgeConfig(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): CrossChannelBridgeConfig {
  const channelName = (env.CODEBUDDY_CONVERSATION_CHANNEL || 'telegram').trim();
  const channelId = (
    env.CODEBUDDY_CONVERSATION_CHANNEL_ID || env.CODEBUDDY_SENSORY_ALERT_CHAT || ''
  ).trim();
  const channel = CHANNEL_TYPES.has(channelName as ChannelType)
    ? (channelName as ChannelType)
    : undefined;
  const companionName = (env.CODEBUDDY_ROBOT_NAME || 'Lisa').trim() || 'Lisa';
  const conversationId =
    (env.CODEBUDDY_CONVERSATION_THREAD_ID || companionName.toLowerCase()).trim() || 'companion';
  const target = channel && channelId
    ? {
        channel,
        channelId,
        ...(env.CODEBUDDY_CONVERSATION_CHANNEL_THREAD?.trim()
          ? { threadId: env.CODEBUDDY_CONVERSATION_CHANNEL_THREAD.trim() }
          : {}),
      }
    : undefined;
  const requested = envTrue(env.CODEBUDDY_CONVERSATION_BRIDGE, true);
  const configuredMax = Number(env.CODEBUDDY_CONVERSATION_MAX_EVENTS ?? 200);
  const maxEvents = Number.isFinite(configuredMax)
    ? Math.max(20, Math.min(2_000, Math.floor(configuredMax)))
    : 200;
  const defaultMaxHistoryBytes = Math.max(256 * 1_024, maxEvents * 4_096);
  const configuredHistoryBytes = Number(
    env.CODEBUDDY_CONVERSATION_MAX_HISTORY_BYTES ?? defaultMaxHistoryBytes
  );
  const maxHistoryBytes = Number.isFinite(configuredHistoryBytes)
    ? Math.max(32 * 1_024, Math.min(64 * 1_024 * 1_024, Math.floor(configuredHistoryBytes)))
    : defaultMaxHistoryBytes;
  const configuredCoworkHistory = Number(env.CODEBUDDY_CONVERSATION_COWORK_HISTORY ?? 24);
  const coworkHistoryTurns = Number.isFinite(configuredCoworkHistory)
    ? Math.max(4, Math.min(80, Math.floor(configuredCoworkHistory)))
    : 24;

  return {
    enabled: requested,
    companionName,
    conversationId,
    ...(target ? { target } : {}),
    mirrorVoice: envTrue(env.CODEBUDDY_CONVERSATION_MIRROR_VOICE, true),
    coworkEnabled: envTrue(env.CODEBUDDY_CONVERSATION_COWORK, true),
    mirrorCowork: envTrue(env.CODEBUDDY_CONVERSATION_MIRROR_COWORK, true),
    coworkHistoryTurns,
    persist: envTrue(env.CODEBUDDY_CONVERSATION_PERSIST, true),
    historyPath:
      env.CODEBUDDY_CONVERSATION_HISTORY_PATH?.trim() ||
      join(home, '.codebuddy', 'conversations', `${safeFileName(conversationId)}.jsonl`),
    maxEvents,
    maxHistoryBytes,
  };
}

const JOURNAL_LOCK_STALE_MS = 30_000;
const JOURNAL_LOCK_WAIT_MS = JOURNAL_LOCK_STALE_MS;
const JOURNAL_LOCK_RETRY_MS = 25;
const MIN_JOURNAL_BYTES = 32 * 1_024;
const MAX_PERSISTED_EVENT_CONTENT_CHARS = 16_384;
const MAX_PERSISTED_METADATA_CHARS = 512;
const INTERNAL_COWORK_CONTEXT_MARKERS = [
  /\[Attached files - use Read tool to access them\]/i,
  /\[Attached file text excerpts - verify against source before final answers\]/i,
  /\[Document workshop (?:guidance|path hints)\]/i,
  /\[Video(?: URL)? understanding guidance\]/i,
  /<context_mentions\b[^>]*>\s*<[^>]+\bsource=/i,
  /<icm_memories\b[^>]*>\s*Relevant memories from past sessions:/i,
  /<project_context\b[^>]*\bproject=/i,
  /<project_(instructions|knowledge|memory)\b[\s\S]*<\/project_\1>/i,
  /<session_recall_context\b[\s\S]*<\/session_recall_context>/i,
] as const;

/** Defense in depth: enriched Cowork engine prompts are never shareable conversation turns. */
export function isSafeCoworkSharedContent(content: string): boolean {
  return !INTERNAL_COWORK_CONTEXT_MARKERS.some((marker) => marker.test(content));
}

function eventIsSafeForSharedConversation(event: CrossChannelConversationEvent): boolean {
  return event.origin !== 'cowork' || isSafeCoworkSharedContent(event.content);
}

/** Orders the durable copies made within the same millisecond. */
let keptTurnSequence = 0;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function journalByteLimit(config: CrossChannelBridgeConfig): number {
  const requested = config.maxHistoryBytes
    ?? Math.max(256 * 1_024, config.maxEvents * 4_096);
  return Math.max(MIN_JOURNAL_BYTES, Math.min(64 * 1_024 * 1_024, requested));
}

function boundedPersistedMetadata(value: string): string {
  if (value.length <= MAX_PERSISTED_METADATA_CHARS) return value;
  const digest = createHash('sha256').update(value).digest('hex').slice(0, 32);
  const prefixLength = MAX_PERSISTED_METADATA_CHARS - digest.length - 1;
  return `${value.slice(0, prefixLength)}~${digest}`;
}

function externalDedupKey(origin: ConversationOrigin, externalId: string): string {
  return `${origin}:${boundedPersistedMetadata(externalId)}`;
}

function serializedEventBytes(event: CrossChannelConversationEvent): number {
  return Buffer.byteLength(`${JSON.stringify(event)}\n`, 'utf8');
}

function persistedEventWithin(
  event: CrossChannelConversationEvent,
  maxBytes: number,
): CrossChannelConversationEvent {
  // At the minimum journal size, maxBytes/8 leaves room for four-byte UTF-8,
  // JSON metadata and at least one additional recent turn.
  const contentLimit = Math.min(
    MAX_PERSISTED_EVENT_CONTENT_CHARS,
    Math.max(256, Math.floor(maxBytes / 8)),
  );
  const bounded: CrossChannelConversationEvent = {
    ...event,
    id: boundedPersistedMetadata(event.id),
    conversationId: boundedPersistedMetadata(event.conversationId),
    content: event.content.slice(0, contentLimit),
    timestamp: boundedPersistedMetadata(event.timestamp),
    ...(event.externalId
      ? { externalId: boundedPersistedMetadata(event.externalId) }
      : {}),
    ...(event.channelId
      ? { channelId: boundedPersistedMetadata(event.channelId) }
      : {}),
    ...(event.threadId
      ? { threadId: boundedPersistedMetadata(event.threadId) }
      : {}),
  };
  if (serializedEventBytes(bounded) <= maxBytes) return bounded;

  // JSON escaping can expand quotes, control characters, and backslashes far
  // beyond their UTF-8 input size. Find the longest content prefix whose full
  // serialized event (including its newline) fits the journal byte ceiling.
  let lower = 0;
  let upper = bounded.content.length;
  while (lower < upper) {
    const midpoint = Math.ceil((lower + upper) / 2);
    const candidate = { ...bounded, content: bounded.content.slice(0, midpoint) };
    if (serializedEventBytes(candidate) <= maxBytes) lower = midpoint;
    else upper = midpoint - 1;
  }
  let content = bounded.content.slice(0, lower);
  let result = { ...bounded, content };
  // A slice can split a surrogate pair, whose escaped JSON form is slightly
  // larger than the intact character. Keep the final invariant exact even at
  // that boundary.
  while (content && serializedEventBytes(result) > maxBytes) {
    content = content.slice(0, -1);
    result = { ...bounded, content };
  }
  return result;
}

function eventIsValid(value: unknown): value is CrossChannelConversationEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Partial<CrossChannelConversationEvent>;
  return (
    typeof event.id === 'string' &&
    typeof event.conversationId === 'string' &&
    (event.role === 'user' || event.role === 'assistant') &&
    typeof event.content === 'string' &&
    (event.origin === 'voice' || event.origin === 'channel' || event.origin === 'cowork') &&
    typeof event.timestamp === 'string' &&
    (event.externalId === undefined || typeof event.externalId === 'string') &&
    (event.channel === undefined || CHANNEL_TYPES.has(event.channel)) &&
    (event.channelId === undefined || typeof event.channelId === 'string') &&
    (event.threadId === undefined || typeof event.threadId === 'string')
  );
}

// O_APPEND is preserved. Only the newly written bytes are read back.
async function appendVerified(file: string, text: string): Promise<void> {
  const expected = Buffer.from(text);
  await appendFile(file, text, { encoding: 'utf8', mode: 0o600 });
  const reader = await open(file, 'r');
  try {
    const offset = (await reader.stat()).size - expected.length;
    const tail = Buffer.alloc(expected.length);
    if (offset < 0 || (await reader.read(tail, 0, tail.length, offset)).bytesRead !== tail.length ||
        !tail.equals(expected)) throw new Error('incomplete journal append');
  } finally {
    await reader.close();
  }
}

async function existingClaim(
  historyPath: string,
  candidate: CrossChannelConversationEvent,
  recovering: boolean,
  failedAppend: boolean,
  assertOwned: () => void,
): Promise<DurableTurnClaim | undefined> {
  let raw: string;
  try {
    raw = await readFile(historyPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  // The existing deduplication pass also gives us the last byte. Seal a
  // valid final object or isolate a fragment before accepting any duplicate.
  if (raw && !raw.endsWith('\n')) {
    assertOwned();
    await appendVerified(historyPath, '\n');
    raw += '\n';
  }
  const candidateConversationId = boundedPersistedMetadata(candidate.conversationId);
  const candidateId = boundedPersistedMetadata(candidate.id);
  const candidateExternalId = candidate.externalId
    ? externalDedupKey(candidate.origin, candidate.externalId)
    : undefined;
  const lines = raw.split('\n');
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let persisted: unknown;
    try {
      persisted = JSON.parse(line);
    } catch { continue; }
    if (!eventIsValid(persisted) ||
        boundedPersistedMetadata(persisted.conversationId) !== candidateConversationId) continue;
    if (recovering && index === 0 && 'compacted' in persisted && persisted.compacted === true &&
        candidate.timestamp < persisted.timestamp) {
      logger.warn('[conversation-bridge] Skipping a recovery copy older than the retained history window. Its delivery cannot be confirmed.');
      return 'duplicate';
    }
    if (candidateExternalId && persisted.externalId &&
        externalDedupKey(persisted.origin, persisted.externalId) === candidateExternalId) {
      // A reported append failure can still have left a complete line.
      // Only a failed copy of that exact event can mark it as unhandled.
      // An explicit false fences off leftover copies after the retry wins.
      const repair = failedAppend && persisted.id === candidateId && persisted.awaitingRetry === undefined;
      const retry = persisted.awaitingRetry === true && !candidate.awaitingRetry;
      if ((repair || retry) && candidate.origin === 'channel' &&
          candidate.role === 'user' && persisted.role === 'user') {
        persisted.awaitingRetry = repair;
        lines[index] = JSON.stringify(persisted);
        await writeFileAtomic(historyPath, lines.join('\n'), { beforeRename: assertOwned });
        return repair ? 'duplicate' : 'committed';
      }
      return 'duplicate';
    }
    if (boundedPersistedMetadata(persisted.id) === candidateId) return 'duplicate';
  }
  return undefined;
}

function mirroredLabel(event: CrossChannelConversationEvent, companionName: string): string {
  const speaker = event.role === 'user' ? resolveUserName() : companionName;
  if (event.origin === 'cowork') {
    return `💻 ${speaker} (Cowork)\n${event.content}`;
  }
  const icon = event.role === 'user' ? '🎙️' : '🔊';
  return `${icon} ${speaker} (voix)\n${event.content}`;
}

type FreshContextResolver = (
  heard: string,
  history: ConversationTurn[],
) => Pick<
  PrefetchedTurnContext,
  'speech' | 'text' | 'citations' | 'fetchedAt' | 'freshness'
> | null;

function comparableText(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLocaleLowerCase('fr');
}

/** Keep spoken prose natural while giving the mirrored text turn dated, clickable evidence. */
export function voiceMirrorContentForEvent(
  event: CrossChannelConversationEvent,
  history: CrossChannelConversationEvent[],
  resolveFreshContext: FreshContextResolver = resolvePrefetchedTurnContextForConversation,
): string {
  if (event.role !== 'assistant') return event.content;
  const priorEvents = history.filter((candidate) => candidate.id !== event.id);
  const previousUser = [...priorEvents]
    .reverse()
    .find((candidate) => candidate.role === 'user' && candidate.origin === 'voice');
  if (!previousUser) return event.content;
  const context = resolveFreshContext(
    previousUser.content,
    priorEvents.map(({ role, content }) => ({ role, content })),
  );
  if (!context?.citations.length) return event.content;
  const collectedAt = new Date(context.fetchedAt).toISOString();
  if (comparableText(event.content) === comparableText(context.speech)) {
    return [
      `Bulletin ${context.freshness}, collecte ${collectedAt}.`,
      context.text,
    ].join('\n');
  }
  if (/https?:\/\//i.test(event.content)) return event.content;
  const sources = context.citations
    .slice(0, 5)
    .map((citation, index) => `${index + 1}. ${citation.title} — ${citation.url}`)
    .join('\n');
  return [
    event.content,
    '',
    `Sources du bulletin (${context.freshness}, collecte ${collectedAt}) :`,
    sources,
  ].join('\n');
}

async function defaultDeliver(
  target: CrossChannelTarget,
  content: string,
  contentType: ContentType
): Promise<boolean> {
  const result = await getChannelManager().send(target.channel, {
    channelId: target.channelId,
    content,
    contentType,
    ...(target.threadId ? { threadId: target.threadId } : {}),
    parseMode: 'plain',
  });
  if (result.success) return true;

  // The sensory Telegram token can still deliver before the channel manager has
  // connected. It is deliberately restricted to the same configured alert chat.
  if (
    target.channel === 'telegram' &&
    target.channelId === process.env.CODEBUDDY_SENSORY_ALERT_CHAT &&
    process.env.CODEBUDDY_SENSORY_ALERT_TOKEN
  ) {
    const { sendTelegramAlert } = await import('../sensory/alert.js');
    return sendTelegramAlert(content);
  }
  logger.warn(`[conversation-bridge] delivery failed on ${target.channel}: ${result.error ?? 'unknown error'}`);
  return false;
}

/**
 * One logical Lisa thread shared by the resident microphone and a configured
 * messaging channel. Appends are projected synchronously in memory. Mirrored
 * delivery waits for the private journal's durable idempotency claim so two
 * processes can never send the same logical turn twice.
 */
export class CrossChannelConversationBridge {
  private readonly events: CrossChannelConversationEvent[] = [];
  private readonly eventIds = new Set<string>();
  private readonly externalIds = new Set<string>();
  private readonly deliver: NonNullable<CrossChannelBridgeDependencies['deliver']>;
  private readonly now: NonNullable<CrossChannelBridgeDependencies['now']>;
  private readonly createId: NonNullable<CrossChannelBridgeDependencies['createId']>;
  private readonly voiceMirrorContent: NonNullable<
    CrossChannelBridgeDependencies['voiceMirrorContent']
  >;
  private lastHistoryMtimeMs = -1;
  private lastHistorySize = -1;
  private persistenceQueue: Promise<void> = Promise.resolve();
  /** Commit + mirror operations are ordered so Telegram cannot see Lisa before the user turn. */
  private deliveryQueue: Promise<void> = Promise.resolve();
  /** Turns the journal does not hold yet, with the path of their durable copy when there is one. */
  private readonly waiting = new Map<CrossChannelConversationEvent, string | undefined>();
  private readonly failed = new Set<CrossChannelConversationEvent>();
  private closing = false;

  constructor(
    readonly config: CrossChannelBridgeConfig = resolveCrossChannelBridgeConfig(),
    dependencies: CrossChannelBridgeDependencies = {}
  ) {
    this.deliver = dependencies.deliver ?? defaultDeliver;
    this.now = dependencies.now ?? (() => new Date());
    this.createId = dependencies.createId ?? randomUUID;
    this.voiceMirrorContent = dependencies.voiceMirrorContent ?? voiceMirrorContentForEvent;
    this.loadPersistedHistory(true);
    this.resumeKeptTurns();
  }

  isActive(): boolean {
    // Voice, Cowork, and channel adapters often live in separate processes.
    // Re-read the rendezvous journal here so a process that started before the
    // configured channel was known can become active without a restart.
    this.loadPersistedHistory();
    return this.config.enabled && Boolean(this.config.target);
  }

  matchesChannel(channel: ChannelType, channelId: string, threadId?: string): boolean {
    this.loadPersistedHistory();
    const target = this.config.target;
    if (!this.config.enabled || !target) return false;
    if (target.channel !== channel || target.channelId !== channelId) return false;
    return !target.threadId || target.threadId === threadId;
  }

  history(limit = this.config.maxEvents): ConversationTurn[] {
    this.loadPersistedHistory();
    return this.events.slice(-Math.max(0, limit)).map(({ role, content }) => ({ role, content }));
  }

  snapshot(): CrossChannelConversationEvent[] {
    this.loadPersistedHistory();
    return this.events.map((event) => ({ ...event }));
  }

  /**
   * Return an allowlisted view of relational continuity. Raw dialogue remains
   * exclusively in the private event journal and is never present in this value.
   */
  relationshipSnapshot(): SharedRelationshipSnapshot {
    this.loadPersistedHistory();
    return reduceSharedRelationshipState(this.events, { now: this.now() });
  }

  /** Fixed-label prompt context shared by voice, channels, and Cowork. */
  renderRelationshipContext(): string {
    return renderSharedRelationshipContext(this.relationshipSnapshot());
  }

  /** Wait for this process' queued journal appends and mirrors. */
  async flush(): Promise<void> {
    await Promise.all([this.persistenceQueue, this.deliveryQueue]);
  }

  /** Wait for the local journal only: a slow messaging service must not hold it back. */
  async flushJournal(): Promise<void> {
    await this.persistenceQueue;
  }

  /**
   * First step of a shutdown. The journal lock can be held for longer than a process may take
   * to leave, so every turn still waiting is copied to its own file, synchronously, and so is
   * any turn that arrives later. The next bridge opened on this journal writes the copies.
   * Returns how many turns have neither been written nor copied: at 0 the process can end at
   * any moment without losing one.
   */
  prepareToClose(): number {
    this.closing = true;
    let exposed = 0;
    for (const [event, copy] of this.waiting) {
      if (!copy && !this.keepTurn(event)) exposed += 1;
    }
    return exposed;
  }

  private get keptTurnsDirectory(): string {
    return `${this.config.historyPath}.pending`;
  }

  private keepTurn(event: CrossChannelConversationEvent): boolean {
    // Names sort in the order of the turns, within a process and from one start to the next.
    const order = [Date.now(), keptTurnSequence++].map((part) => String(part).padStart(15, '0'));
    const copy = join(this.keptTurnsDirectory, `${order.join('-')}-${randomUUID()}.json`);
    try {
      mkdirSync(this.keptTurnsDirectory, { recursive: true, mode: 0o700 });
      const kept = persistedEventWithin(event, journalByteLimit(this.config));
      writeFileAtomicSync(copy, `${JSON.stringify(kept)}\n`);
      this.waiting.set(event, copy);
      return true;
    } catch (error) {
      logger.warn(
        `[conversation-bridge] turn not kept for the next start: ${error instanceof Error ? error.message : String(error)}`
      );
      return false;
    }
  }

  /**
   * Write the turns a previous process had to leave behind. The duplicate check made under the
   * journal lock covers a copy already written, by that process or by another reader. They are
   * not mirrored: their moment has passed.
   */
  private resumeKeptTurns(): void {
    if (!this.config.persist) return;
    let names: string[];
    try {
      names = readdirSync(this.keptTurnsDirectory).filter((name) => name.endsWith('.json')).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const copy = join(this.keptTurnsDirectory, name);
      try {
        const event = JSON.parse(readFileSync(copy, 'utf8')) as unknown;
        if (!eventIsValid(event) || !eventIsSafeForSharedConversation(event)) {
          throw new Error('not a shared conversation turn');
        }
        this.waiting.set(event, copy);
        void this.enqueuePersist(event, true);
      } catch (error) {
        // Another process may have just written this turn and removed its copy.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        logger.warn(
          `[conversation-bridge] kept turn ${name} is unreadable: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  private enqueuePersist(event: CrossChannelConversationEvent, replay = false): Promise<DurableTurnClaim> {
    const committed = this.persistenceQueue.then(async () => {
      // Retry only earlier failures. An explicit transport retry of the same
      // external ID must itself be allowed to win the durable claim.
      for (const previous of this.failed) {
        if (event.externalId && previous.origin === event.origin && previous.externalId === event.externalId) continue;
        await this.persistWaiting(previous, true);
      }
      const claim = await this.persistWaiting(event, replay);
      if (claim !== 'failed' && event.externalId) {
        for (const previous of this.failed) {
          if (previous.origin === event.origin && previous.externalId === event.externalId) {
            this.forgetWaiting(previous);
          }
        }
      }
      return claim;
    });
    // Keep the queue alive after a failed append; callers still receive the
    // precise claim result through `committed`.
    this.persistenceQueue = committed.then(
      () => undefined,
      () => undefined,
    );
    return committed;
  }

  private async persistWaiting(event: CrossChannelConversationEvent, replay: boolean): Promise<DurableTurnClaim> {
    const claim = await this.persist(event, replay);
    if (claim === 'failed') {
      if (event.origin === 'channel' && event.role === 'user' && event.externalId) event.awaitingRetry = true;
      this.failed.add(event);
      if (!this.waiting.get(event)) this.keepTurn(event);
    } else {
      this.forgetWaiting(event);
    }
    return claim;
  }

  private forgetWaiting(event: CrossChannelConversationEvent): void {
    const copy = this.waiting.get(event);
    if (copy) {
      try {
        unlinkSync(copy);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          logger.warn('[conversation-bridge] written copy remains pending removal');
        }
      }
    }
    this.waiting.delete(event);
    this.failed.delete(event);
  }

  async recordVoiceTurn(turn: ConversationTurn, externalId?: string): Promise<boolean> {
    if (!this.isActive()) return false;
    const target = this.config.target;
    const appended = this.append({
      ...turn,
      origin: 'voice',
      ...(externalId ? { externalId } : {}),
      ...(target
        ? {
            channel: target.channel,
            channelId: target.channelId,
            ...(target.threadId ? { threadId: target.threadId } : {}),
          }
        : {}),
    });
    if (!appended) return false;
    const { event } = appended;
    return this.enqueueCommittedDelivery(appended.committed, async () => {
      if (!this.config.mirrorVoice || !this.config.target) return true;
      try {
        const deliveryContent = this.voiceMirrorContent(event, this.events);
        return await this.deliver(
          this.config.target,
          mirroredLabel({ ...event, content: deliveryContent }, this.config.companionName),
          'text'
        );
      } catch (error) {
        logger.warn(
          `[conversation-bridge] voice mirror failed: ${error instanceof Error ? error.message : String(error)}`
        );
        return false;
      }
    });
  }

  recordChannelTurn(input: CrossChannelChannelTurnInput): boolean {
    return Boolean(this.appendChannelTurn(input));
  }

  /**
   * Persist a channel turn before its caller continues. Unlike the legacy
   * optimistic boolean API above, this reports the cross-process claim result:
   * only the process that durably appended a duplicated external ID gets true.
   */
  async recordChannelTurnDurably(input: CrossChannelChannelTurnInput): Promise<boolean> {
    return (await this.claimChannelTurnDurably(input)) === 'committed';
  }

  /**
   * Claim a channel update with a discriminated outcome. Callers may silently
   * ignore an idempotent transport retry, but must not mistake journal failure
   * for a duplicate and lose the user's message without feedback.
   */
  async claimChannelTurnDurably(
    input: CrossChannelChannelTurnInput,
  ): Promise<DurableTurnClaim> {
    if (!this.matchesChannel(input.channel, input.channelId, input.threadId)) return 'failed';
    const content = input.content.replace(/\s+/g, ' ').trim();
    if (!content) return 'failed';
    if (input.externalId && this.externalIds.has(externalDedupKey('channel', input.externalId))) {
      // A complete line may be visible before its failed copy has been replayed.
      await this.persistenceQueue;
      for (const previous of this.failed) {
        if (previous.awaitingRetry && previous.externalId === input.externalId) {
          if (await this.enqueuePersist(previous, true) === 'failed') return 'failed';
        }
      }
      this.loadPersistedHistory();
      if (this.externalIds.has(externalDedupKey('channel', input.externalId))) return 'duplicate';
    }
    const appended = this.appendChannelTurn(input);
    return appended ? appended.committed : 'duplicate';
  }

  /** Record content already delivered on the configured channel, without echoing it. */
  async recordTargetChannelTurnDurably(
    turn: ConversationTurn,
    externalId?: string,
  ): Promise<boolean> {
    if (!this.isActive() || !this.config.target) return false;
    const target = this.config.target;
    return this.recordChannelTurnDurably({
      ...turn,
      channel: target.channel,
      channelId: target.channelId,
      ...(target.threadId ? { threadId: target.threadId } : {}),
      ...(externalId ? { externalId } : {}),
    });
  }

  private appendChannelTurn(input: CrossChannelChannelTurnInput): {
    event: CrossChannelConversationEvent;
    committed: Promise<DurableTurnClaim>;
  } | null {
    if (!this.matchesChannel(input.channel, input.channelId, input.threadId)) return null;
    return this.append({
      role: input.role,
      content: input.content,
      origin: 'channel',
      channel: input.channel,
      channelId: input.channelId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.externalId ? { externalId: input.externalId } : {}),
    });
  }

  /**
   * Add a turn produced by an explicitly linked Cowork companion session.
   * The session/message pair is the cross-process idempotency key, so a
   * renderer retry cannot duplicate a personal turn in the shared journal.
   */
  async recordCoworkTurn(
    turn: ConversationTurn,
    input: { sessionId: string; messageId: string }
  ): Promise<boolean> {
    if (!this.isActive() || !this.config.coworkEnabled) return false;
    if (!isSafeCoworkSharedContent(turn.content)) {
      logger.warn('[conversation-bridge] blocked an enriched Cowork prompt at the shared boundary');
      return false;
    }
    const target = this.config.target;
    const appended = this.append({
      ...turn,
      origin: 'cowork',
      externalId: `${input.sessionId}:${input.messageId}`,
      ...(target
        ? {
            channel: target.channel,
            channelId: target.channelId,
            ...(target.threadId ? { threadId: target.threadId } : {}),
          }
        : {}),
    });
    if (!appended) return false;
    const { event } = appended;
    return this.enqueueCommittedDelivery(appended.committed, async () => {
      if (!this.config.mirrorCowork || !target) return true;
      try {
        const delivered = await this.deliver(target, mirroredLabel(event, this.config.companionName), 'text');
        if (!delivered) logger.warn('[conversation-bridge] Cowork mirror failed after local acceptance');
        return delivered;
      } catch (error) {
        logger.warn(
          `[conversation-bridge] Cowork mirror failed: ${error instanceof Error ? error.message : String(error)}`
        );
        return false;
      }
    });
  }

  private enqueueCommittedDelivery(
    committed: Promise<DurableTurnClaim>,
    deliver: () => Promise<boolean>,
  ): Promise<boolean> {
    const operation = this.deliveryQueue.then(async () => {
      if ((await committed) !== 'committed') return false;
      return deliver();
    });
    this.deliveryQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private append(
    input: ConversationTurn & {
      origin: ConversationOrigin;
      externalId?: string;
      channel?: ChannelType;
      channelId?: string;
      threadId?: string;
    }
  ): { event: CrossChannelConversationEvent; committed: Promise<DurableTurnClaim> } | null {
    const content = input.content.replace(/\s+/g, ' ').trim();
    if (!content) return null;
    if (input.externalId && this.externalIds.has(externalDedupKey(input.origin, input.externalId))) {
      return null;
    }

    const latest = this.events.at(-1);
    const now = this.now();
    if (
      !input.externalId &&
      latest?.origin === input.origin &&
      latest.role === input.role &&
      latest.content === content &&
      now.getTime() - new Date(latest.timestamp).getTime() < 5_000
    ) {
      return null;
    }

    const event: CrossChannelConversationEvent = {
      id: this.createId(),
      conversationId: this.config.conversationId,
      role: input.role,
      content,
      origin: input.origin,
      timestamp: now.toISOString(),
      ...(input.externalId ? { externalId: input.externalId } : {}),
      ...(input.channel ? { channel: input.channel } : {}),
      ...(input.channelId ? { channelId: input.channelId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
    };
    this.events.push(event);
    this.eventIds.add(boundedPersistedMetadata(event.id));
    if (input.externalId) this.externalIds.add(externalDedupKey(input.origin, input.externalId));
    this.trimEventWindow();
    if (!this.config.persist) return { event, committed: Promise.resolve('committed') };
    this.waiting.set(event, undefined);
    if (this.closing) this.keepTurn(event);
    return { event, committed: this.enqueuePersist(event) };
  }

  private lockAdvice(): string {
    return `After a crash, remove ${this.config.historyPath}.lock manually only if no other Code Buddy instance is running, including in other containers.`;
  }

  private loadPersistedHistory(opening = false): void {
    if (!this.config.persist || !existsSync(this.config.historyPath)) return;
    try {
      const lockPath = `${this.config.historyPath}.lock`;
      let lock: ReturnType<typeof journalLockState> = 'free';
      try {
        const info = lstatSync(lockPath, { throwIfNoEntry: false });
        if (info?.isDirectory()) {
          lock = journalLockState(readdirSync(lockPath));
        } else if (info && (!info.isFile() || info.size !== 0 || Date.now() - info.mtimeMs < JOURNAL_LOCK_STALE_MS)) {
          lock = 'unknown';
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') lock = 'unknown';
      }
      // Keep the last complete view while a writer is active.
      if (lock !== 'free') {
        if (opening) {
          const advice = lock === 'busy'
            ? `Wait for the writer holding ${lockPath} to finish. If the wait continues, check for a crash on the host or in another container. A write timeout will show recovery steps.`
            : this.lockAdvice();
          logger.warn(`[conversation-bridge] history unavailable while locked. ${advice}`);
        }
        return;
      }
      const historyStat = statSync(this.config.historyPath);
      const mtimeMs = historyStat.mtimeMs;
      const size = historyStat.size;
      // Some filesystems expose a coarse modification timestamp. Size makes an
      // append visible even when two processes write inside the same tick.
      if (mtimeMs === this.lastHistoryMtimeMs && size === this.lastHistorySize) return;
      this.lastHistoryMtimeMs = mtimeMs;
      this.lastHistorySize = size;
      const loaded = readFileSync(this.config.historyPath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .flatMap((line) => {
          try {
            const event = JSON.parse(line) as unknown;
            return eventIsValid(event) &&
              eventIsSafeForSharedConversation(event) &&
              event.conversationId === boundedPersistedMetadata(this.config.conversationId)
              ? [event]
              : [];
          } catch {
            return [];
          }
        })
        .slice(-this.config.maxEvents * 2);
      for (const event of loaded) {
        const eventId = boundedPersistedMetadata(event.id);
        if (!this.eventIds.has(eventId)) {
          this.events.push(event);
          this.eventIds.add(eventId);
        }
        if (event.awaitingRetry !== undefined) {
          const local = this.events.find(item => boundedPersistedMetadata(item.id) === eventId);
          if (local) local.awaitingRetry = event.awaitingRetry;
        }
      }
      this.events.sort((left, right) => left.timestamp.localeCompare(right.timestamp));
      this.trimEventWindow();
      // Voice, Cowork, and Telegram commonly run in separate processes. A
      // bridged event carries its configured destination so another process
      // can discover the same thread without duplicating the chat ID in every env file.
      if (this.config.enabled && !this.config.target) {
        const rendezvous = [...loaded]
          .reverse()
          .find((event) => event.channel && event.channelId);
        if (rendezvous?.channel && rendezvous.channelId) {
          this.config.target = {
            channel: rendezvous.channel,
            channelId: rendezvous.channelId,
            ...(rendezvous.threadId ? { threadId: rendezvous.threadId } : {}),
          };
        }
      }
    } catch (error) {
      logger.warn(
        `[conversation-bridge] history unavailable: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private trimEventWindow(): void {
    while (this.events.length > this.config.maxEvents) this.events.shift();
    // Dedup bookkeeping follows the same bounded privacy window instead of
    // retaining every historical identifier for the lifetime of a daemon.
    this.eventIds.clear();
    this.externalIds.clear();
    for (const event of this.events) {
      this.eventIds.add(boundedPersistedMetadata(event.id));
      if (event.externalId && !event.awaitingRetry) {
        this.externalIds.add(externalDedupKey(event.origin, event.externalId));
      }
    }
  }

  /** Erase the local shared journal and its recovery files as one queued operation. */
  clearHistory(): Promise<void> {
    const clearing = this.persistenceQueue.then(() => this.withJournalLock(async (assertOwned) => {
      try {
        let names: string[] = [];
        try {
          names = readdirSync(this.keptTurnsDirectory);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const file = this.config.historyPath;
        const temporary = /^\.tmp\.[1-9]\d*\.[a-f0-9]{12}$/;
        for (const name of names) {
          const copy = /^\d{15}-\d{15}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json/.exec(name);
          if (name.endsWith('.json') || (copy && temporary.test(name.slice(copy[0].length)))) {
            assertOwned();
            unlinkSync(join(this.keptTurnsDirectory, name));
          }
        }
        for (const name of readdirSync(dirname(file))) {
          if (name.startsWith(basename(file)) && temporary.test(name.slice(basename(file).length))) {
            assertOwned();
            unlinkSync(join(dirname(file), name));
          }
        }
        try {
          assertOwned();
          unlinkSync(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      } catch (error) {
        throw new Error('Cannot clear shared history. Check journal and .pending permissions and retry.', { cause: error });
      }
      for (const event of this.failed) this.waiting.delete(event);
      this.failed.clear();
      this.events.splice(0, this.events.length, ...this.waiting.keys());
      this.trimEventWindow();
      this.lastHistorySize = this.lastHistoryMtimeMs = -1;
    }));
    this.persistenceQueue = clearing.catch(() => undefined);
    return clearing;
  }

  private async withJournalLock<T>(operation: (assertOwned: () => void) => Promise<T>): Promise<T> {
    const file = this.config.historyPath;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + JOURNAL_LOCK_WAIT_MS;
    do {
      const lock = tryJournalLock(file, JOURNAL_LOCK_STALE_MS);
      if (lock) {
        const assertOwned = () => {
          if (!lock.owned()) throw new Error('conversation journal lock lost');
        };
        try {
          return await operation(assertOwned);
        } finally {
          if (lock.owned()) lock.release();
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(JOURNAL_LOCK_RETRY_MS, remaining));
    } while (Date.now() <= deadline);
    throw new Error(`conversation journal lock timed out. ${this.lockAdvice()}`);
  }

  private async persist(event: CrossChannelConversationEvent, replay: boolean): Promise<DurableTurnClaim> {
    let claimed = false;
    try {
      return await this.withJournalLock(async (check) => {
        const assertOwned = () => {
          try {
            check();
          } catch (error) {
            claimed = false;
            throw error;
          }
        };
        const maxBytes = journalByteLimit(this.config);
        const unhandled = replay && event.origin === 'channel' && event.role === 'user' && event.externalId;
        const persistedEvent = persistedEventWithin(unhandled ? { ...event, awaitingRetry: true } : event, maxBytes);
        // The optimistic in-memory check cannot see another process between its
        // load and append. Recheck both idempotency keys under the journal lock.
        const copy = this.waiting.get(event);
        // A different reader may have committed or cleared this copy while we waited.
        let removed = false;
        if (copy) {
          try {
            await stat(copy);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            removed = true;
          }
        }
        const existing = removed ? 'duplicate'
          : await existingClaim(this.config.historyPath, persistedEvent, Boolean(copy), event.awaitingRetry === true, assertOwned);
        if (existing) {
          // A retry consumes the original line. A losing writer also keeps
          // only the original, never a second optimistic projection.
          const localIndex = this.events.findIndex((candidate) => candidate === event);
          if (localIndex >= 0) this.events.splice(localIndex, 1);
          if (existing === 'committed') {
            for (const old of this.events) {
              if (old.origin === event.origin && old.externalId === event.externalId) old.awaitingRetry = false;
            }
          }
          this.trimEventWindow();
          return existing;
        }
        assertOwned();
        await appendVerified(this.config.historyPath, `${JSON.stringify(persistedEvent)}\n`);
        assertOwned();
        claimed = true;
        try {
          await chmod(this.config.historyPath, 0o600);
        } catch {
          /* advisory on Windows */
        }

        const historyStat = await stat(this.config.historyPath);
        if (historyStat.size > maxBytes) {
          await this.compactPersistedHistory(assertOwned);
        }
        assertOwned();
        return 'committed';
      });
    } catch (error) {
      logger.warn(
        `[conversation-bridge] history append failed: ${error instanceof Error ? error.message : String(error)}`
      );
      // Once the line is read back the claim is durable even if a later stat or
      // compaction step fails. Delivery may proceed exactly once. Otherwise
      // remove the optimistic event/external ID so the same update can retry.
      if (!claimed) {
        const localIndex = this.events.findIndex((candidate) => candidate === event);
        if (localIndex >= 0) this.events.splice(localIndex, 1);
        this.trimEventWindow();
      }
      return claimed ? 'committed' : 'failed';
    }
  }

  /** Called only while holding the cross-process journal lock. */
  private async compactPersistedHistory(assertOwned: () => void): Promise<void> {
    const raw = await readFile(this.config.historyPath, 'utf8');
    const candidates = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const parsed = JSON.parse(line) as unknown;
          return eventIsValid(parsed) &&
            eventIsSafeForSharedConversation(parsed) &&
            parsed.conversationId === boundedPersistedMetadata(this.config.conversationId)
            ? [parsed]
            : [];
        } catch {
          return [];
        }
      })
      .slice(-this.config.maxEvents);
    const maxBytes = journalByteLimit(this.config);
    const retained: CrossChannelConversationEvent[] = [];
    // Mark the window in the same atomic replacement, without a side file.
    const markerBytes = Buffer.byteLength(',"compacted":true');
    let retainedBytes = markerBytes;
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const candidate = persistedEventWithin(candidates[index]!, maxBytes - markerBytes);
      const candidateBytes = Buffer.byteLength(`${JSON.stringify(candidate)}\n`, 'utf8');
      if (retained.length > 0 && retainedBytes + candidateBytes > maxBytes) break;
      retained.unshift(candidate);
      retainedBytes += candidateBytes;
    }
    if (retained[0]) Object.assign(retained[0], { compacted: true });
    const serialized = retained.length > 0
      ? `${retained.map((item) => JSON.stringify(item)).join('\n')}\n`
      : '';
    await writeFileAtomic(this.config.historyPath, serialized, { beforeRename: assertOwned });
  }
}

let bridgeInstance: CrossChannelConversationBridge | null = null;

export function getCrossChannelConversationBridge(): CrossChannelConversationBridge {
  bridgeInstance ??= new CrossChannelConversationBridge();
  return bridgeInstance;
}

export function resetCrossChannelConversationBridge(): void {
  bridgeInstance = null;
}
