import { getSessionLlmRoute } from '../providers/session-llm-route.js';
import { createHash } from 'node:crypto';
import _fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import os from 'os';
import type { ChatEntry } from '../agent/types.js';
import { decryptSessionContent, encryptSessionContent, hasEncryptedSessionContent, SessionDecryptionError } from './session-content.js';
import { getSessionRepository, SessionRepository } from '../database/repositories/session-repository.js';
import type { Message as DBMessage, Session as DBSession } from '../database/schema.js';
import {
  isOptionalSqliteUnavailableError,
  SQLITE_INSTALL_GUIDANCE,
} from '../database/optional-sqlite.js';
import { withSessionLock } from './session-lock.js';
import { logger } from '../utils/logger.js';
import { readJsonAtomicSync, writeFileAtomic, writeJsonAtomic } from '../utils/atomic-write.js';
import { getCliSessionsDir } from '../utils/codebuddy-home.js';

/** Metadata for chat sessions */
import type { CodeBuddyMessage } from '../codebuddy/client.js';

export interface SessionMetadata {
  description?: string;
  tags?: string[];
  securityMode?: 'suggest' | 'auto-edit' | 'full-auto';
  agentMode?: 'plan' | 'code' | 'ask' | 'architect';
  tokenCount?: number;
  totalCost?: number;
  toolCallCount?: number;
  /** IDs of runs associated with this session */
  runIds?: string[];
  /** Search-result preview injected by searchSessions(). */
  searchSnippet?: string;
  searchRole?: string;
  searchScore?: number;
  searchMessageId?: number;
  parentSessionId?: string;
  [key: string]: string | string[] | number | boolean | undefined;
}

export interface SessionTurnUsage {
  costRole?: 'executor' | 'advisor';
  timestamp: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  model?: string;
  provider?: string;
}

export interface SessionUsageSnapshot {
  provider?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  totalCost: number;
  turns?: SessionTurnUsage[];
}

export interface Session {
  /** Sticky protection: metadata changes and forks must remain encrypted. */
  encrypted?: boolean;
  id: string;
  name: string;
  workingDirectory: string;
  model: string;
  messages: SessionMessage[];
  createdAt: Date;
  lastAccessedAt: Date;
  metadata?: SessionMetadata;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalCost?: number;
  turns?: SessionTurnUsage[];
}

export interface SessionMessage {
  /** Only on the latest entry. Inside encrypted message content, never metadata. */
  anthropicTranscript?: CodeBuddyMessage[];
  type: 'user' | 'assistant' | 'tool_result' | 'tool_call' | 'reasoning' | 'plan_progress' | 'steer' | 'diff_preview';
  content: string;
  timestamp: string;
  /** JWT subject of the human author. Assistant turns use `assistant`. */
  authorUserId?: string;
  /** Monotonic per-session order for shared-session fan-out. */
  seq?: number;
  toolCallName?: string;
  toolCallSuccess?: boolean;
  toolCall?: ChatEntry['toolCall'];
  toolCalls?: ChatEntry['toolCalls'];
  toolResult?: ChatEntry['toolResult'];
  truncated?: boolean;
  /** Task state for cross-session continuity */
  taskState?: Record<string, unknown>;
}

type PersistedSession = Omit<Session, 'createdAt' | 'lastAccessedAt'> & {
  createdAt: string;
  lastAccessedAt: string;
};

/**
 * Disk read of one session file.
 * `absent` is only ENOENT. Any other I/O error, or a file that is present but
 * not a valid session, is `unreadable` — callers that erase memory must not
 * treat that as an empty session.
 */
/**
 * Validate the logical id before encoding its filename. Channel keys embed
 * colons and relay URLs; these remain valid, but traversal (`x/../../escaped`)
 * and NUL are refused even though encoding could otherwise hide them. New files
 * use portable names; existing native paths are preserved when their id matches.
 */
export function isSafeSessionId(sessionId: string, sessionsDir: string): boolean {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.includes('\0')) return false;
  const root = path.resolve(sessionsDir);
  const file = path.resolve(root, `${sessionId}.json`);
  return file.startsWith(root + path.sep);
}

/** Encode a single filename without changing the logical id or allowing traversal. */
function portableSessionFilename(sessionId: string): string {
  let name = encodeURIComponent(sessionId).replace(/[!'()*]/g, char =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  // DOS devices remain reserved even with the .json extension.
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    name = `%${name.charCodeAt(0).toString(16).toUpperCase()}${name.slice(1)}`;
  }
  // %00 cannot be the encoding of a valid id (NUL is refused above).
  if (name.length > 200) name = `%00${createHash('sha256').update(sessionId).digest('hex')}`;
  return `${name}.json`;
}

export type SessionFileRead =
  | { state: 'absent' }
  | { state: 'unreadable'; reason: 'io' | 'invalid'; error: string }
  | { state: 'ok'; session: Session };

/**
 * The bytes of one session file, read once, and the session decoded from those
 * same bytes. A copy written from `bytes` keeps the file's at-rest state: an
 * encrypted file gives an encrypted copy, whatever happens after the read.
 */
export type SessionFileCopy =
  | { state: 'absent' }
  | { state: 'unreadable'; reason: 'io' | 'invalid'; error: string }
  | { state: 'ok'; bytes: Buffer; session: Session; sealedAtRest: boolean };

function nodeErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

const FALLBACK_SESSIONS_DIR = path.join(os.tmpdir(), 'codebuddy', 'sessions');
const MAX_SESSIONS = 50;

export interface SessionStoreConfig {
  /** Use SQLite database instead of JSON files */
  useSQLite: boolean;
  encryptionKeyPath?: string;
}

const DEFAULT_CONFIG: SessionStoreConfig = {
  useSQLite: true, // SQLite by default
};

/**
 * Session Store for persisting and restoring chat sessions
 */
function messageKey(message: SessionMessage): string {
  return `${message.type}\0${message.timestamp}\0${message.content}`;
}

export class SessionStore {
  private currentSessionId: string | null = null;
  private autoSave: boolean = true;
  private ephemeral: boolean = false;
  private config: SessionStoreConfig;
  private dbRepository: SessionRepository | null = null;
  private sessionsDir: string;
  /** Messages of the current session that this conversation loaded or wrote. */
  private conversation: { sessionId: string; known?: Set<string> } | null = null;
  private sessionsDirVerified: boolean = false;

  constructor(config: Partial<SessionStoreConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.sessionsDir = getCliSessionsDir();

    // Initialize SQLite repository if enabled
    if (this.config.useSQLite) {
      try {
        this.dbRepository = getSessionRepository();
      } catch {
        // Database startup is async in several entrypoints. Keep SQLite
        // enabled and lazily initialize the repository on first use.
        this.dbRepository = null;
      }
    }
    // Directory will be ensured lazily on first file operation
  }

  /**
   * Ensure the sessions directory exists
   */
  private async ensureSessionsDirectory(): Promise<void> {
    if (this.sessionsDirVerified) {
      return;
    }

    const canUsePreferredDir = await this.ensureWritableDirectory(this.sessionsDir);
    if (canUsePreferredDir) {
      this.sessionsDirVerified = true;
      return;
    }

    if (this.sessionsDir !== FALLBACK_SESSIONS_DIR) {
      const canUseFallbackDir = await this.ensureWritableDirectory(FALLBACK_SESSIONS_DIR);
      if (canUseFallbackDir) {
        this.sessionsDir = FALLBACK_SESSIONS_DIR;
        this.sessionsDirVerified = true;
        return;
      }
    }

    throw new Error(`Unable to access writable sessions directory: ${this.sessionsDir}`);
  }

  /**
   * Ensure a directory exists and is writable.
   */
  private async ensureWritableDirectory(dir: string): Promise<boolean> {
    const probeFile = path.join(dir, `.codebuddy-write-test-${process.pid}-${Date.now()}`);

    try {
      await fsPromises.mkdir(dir, { recursive: true });
      // Validate actual write capability (sandbox policies may still block writes
      // even when access checks pass).
      await fsPromises.writeFile(probeFile, '');
      await fsPromises.unlink(probeFile);
      return true;
    } catch {
      await fsPromises.unlink(probeFile).catch(() => {});
      return false;
    }
  }

  private async ensureDatabaseRepository(): Promise<SessionRepository | null> {
    if (!this.config.useSQLite) {
      return null;
    }

    if (this.dbRepository) {
      return this.dbRepository;
    }

    try {
      const { initializeDatabase } = await import('../database/database-manager.js');
      await initializeDatabase();
      this.dbRepository = getSessionRepository();
      return this.dbRepository;
    } catch (error) {
      const guidance = isOptionalSqliteUnavailableError(error) ? ` ${SQLITE_INSTALL_GUIDANCE}` : '';
      logger.warn(`[session-store] SQLite unavailable; using JSON session persistence.${guidance}`, {
        error: error instanceof Error ? error.message : String(error),
      });
      this.config.useSQLite = false;
      return null;
    }
  }

  /**
   * Create a new session
   */
  async createSession(name?: string, model?: string): Promise<Session> {
    const session: Session = {
      id: this.generateSessionId(),
      name: name || `Session ${new Date().toLocaleDateString()}`,
      workingDirectory: process.cwd(),
      model: model || getSessionLlmRoute()?.model || 'unknown',
      messages: [],
      createdAt: new Date(),
      lastAccessedAt: new Date()
    };

    // Store in SQLite if enabled
    const dbRepository = await this.ensureDatabaseRepository();
    if (dbRepository) {
      dbRepository.createSession({
        id: session.id,
        project_path: session.workingDirectory,
        name: session.name,
        model: session.model,
      });
    }

    await this.saveSession(session);
    this.currentSessionId = session.id;
    this.conversation = { sessionId: session.id, known: new Set() };

    return session;
  }

  /**
   * Save a session to disk (with file locking to prevent concurrent write corruption)
   * Skipped entirely when ephemeral mode is enabled.
   */
  async saveSession(session: Session): Promise<void> {
    if (this.ephemeral) return;
    await this.ensureSessionsDirectory();
    const filePath = this.getSessionFilePath(session.id);

    await withSessionLock(filePath, async () => {
      await this.writeSessionUnlocked(session);
    });
  }

  /**
   * Serialize and write a session to disk WITHOUT acquiring a lock.
   *
   * Used by code paths that already hold the lock (e.g. addMessageToCurrentSession
   * wraps load→mutate→save in a single withSessionLock call). Callers MUST
   * hold the session lock before invoking this.
   */
  private async writeSessionUnlocked(session: Session): Promise<void> {
    if (this.ephemeral) return;
    const filePath = this.getSessionFilePath(session.id);
    const data = {
      ...session,
      ...(this.shouldEncrypt(session) ? { encrypted: true } : {}),
      messages: this.shouldEncrypt(session)
        ? await encryptSessionContent(session.messages, this.config.encryptionKeyPath)
        : session.messages,
      createdAt: session.createdAt.toISOString(),
      lastAccessedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(filePath, data, { mode: 0o600 });
  }

  /**
   * How this store keeps message content at rest. A copy of a session's
   * messages written elsewhere (a reset archive) must follow the same rule.
   * Without a session, only the process-wide setting applies.
   */
  contentProtection(session: Pick<Session, 'messages' | 'encrypted'> | null): { encrypt: boolean; keyPath?: string } {
    const encrypt = session
      ? this.shouldEncrypt(session)
      : process.env.SESSION_ENCRYPTION === 'true';
    return { encrypt, ...(this.config.encryptionKeyPath ? { keyPath: this.config.encryptionKeyPath } : {}) };
  }

  private shouldEncrypt(session: Pick<Session, 'messages' | 'encrypted'>): boolean {
    return session.encrypted === true || process.env.SESSION_ENCRYPTION === 'true' || hasEncryptedSessionContent(session.messages);
  }

  private decodeContent(session: Pick<Session, 'messages' | 'encrypted'>): Pick<Session, 'messages' | 'encrypted'> {
    const encrypted = hasEncryptedSessionContent(session.messages);
    if (session.encrypted && !encrypted) throw new SessionDecryptionError(new Error('Missing encrypted envelope'));
    return {
      messages: decryptSessionContent(session.messages, this.config.encryptionKeyPath),
      ...(encrypted ? { encrypted: true } : {}),
    };
  }

  /**
   * Read one session file without collapsing an access error into "missing".
   * Does not recover from `.bak` and does not write. ENOENT is `absent`.
   * A permission error, an empty file, or JSON that is not a session is
   * `unreadable`. A bad shape used to be returned as null from `loadSession`
   * (F32) so ordinary callers could continue; that null is not an absence.
   */
  async readSessionFileState(sessionId: string): Promise<SessionFileRead> {
    if (!isSafeSessionId(sessionId, this.sessionsDir)) return { state: 'absent' };
    const filePath = this.getSessionFilePath(sessionId);
    let raw: string;
    try {
      raw = await fsPromises.readFile(filePath, 'utf8');
    } catch (error) {
      if (nodeErrorCode(error) === 'ENOENT') return { state: 'absent' };
      return {
        state: 'unreadable',
        reason: 'io',
        error: error instanceof Error ? error.message : 'unreadable',
      };
    }
    return this.decodeSessionFile(raw);
  }

  /**
   * Read one session file's bytes under the session lock, for a verbatim copy.
   * The session is decoded from the bytes returned, never from a second read.
   * A lock held by another process throws. ENOENT is `absent`, without a lock.
   */
  async readSessionFileCopy(sessionId: string): Promise<SessionFileCopy> {
    const filePath = this.getSessionFilePath(sessionId);
    const readBytes = async (): Promise<Buffer | SessionFileCopy> => {
      try {
        return await fsPromises.readFile(filePath);
      } catch (error) {
        if (nodeErrorCode(error) === 'ENOENT') return { state: 'absent' };
        return { state: 'unreadable', reason: 'io', error: error instanceof Error ? error.message : 'unreadable' };
      }
    };
    const first = await readBytes();
    if (!Buffer.isBuffer(first)) return first;
    return withSessionLock(filePath, async () => {
      const bytes = await readBytes();
      if (!Buffer.isBuffer(bytes)) return bytes;
      const read = this.decodeSessionFile(bytes.toString('utf8'));
      if (read.state !== 'ok') return read;
      // decodeContent marks a session encrypted exactly when the file holds the envelope.
      return { state: 'ok', bytes, session: read.session, sealedAtRest: read.session.encrypted === true };
    });
  }

  /**
   * Empty a session's messages only if its file still holds `expected`, the
   * bytes a caller copied out. Check and write run in one section under the
   * session lock, so no writer that takes the lock can land between them: a
   * turn added since the copy leaves the file as it is and returns `changed`.
   * The SQLite index rows of the session are deleted in the same section,
   * after the emptied file is written: a turn is written to both under this
   * lock, so neither can gain a turn in between. The index loses the turns
   * only once the file no longer holds them, so a session whose file keeps
   * its turns stays found by the search.
   * `beforeRead` runs first inside that section, `beforeWrite` right before
   * the file is written, `beforeIndexPurge` right before the index purge. A
   * throw from `beforeRead` or `beforeWrite` stops there with nothing erased.
   * Any failure from the write on (including one reported after the rename,
   * or from the index purge) puts `expected` back in the file before it is
   * rethrown, and the index purge is one transaction: both stores stay as
   * they were. Only if that restore fails too (it is logged) can the file
   * stay emptied while the index keeps the turns; the archive keeps them.
   */
  async clearSessionMessagesIfUnchanged(
    sessionId: string,
    expected: Buffer,
    options: {
      encrypt: boolean;
      beforeRead?: () => void;
      beforeIndexPurge?: () => void;
      beforeWrite?: () => void;
    },
  ): Promise<'cleared' | 'changed' | 'protection-changed'> {
    const filePath = this.getSessionFilePath(sessionId);
    return withSessionLock(filePath, async () => {
      options.beforeRead?.();
      let bytes: Buffer;
      try {
        bytes = await fsPromises.readFile(filePath);
      } catch (error) {
        if (nodeErrorCode(error) === 'ENOENT') return 'changed';
        throw error;
      }
      if (!bytes.equals(expected)) return 'changed';
      const read = this.decodeSessionFile(bytes.toString('utf8'));
      if (read.state !== 'ok') return 'changed';
      if (this.shouldEncrypt(read.session) !== options.encrypt) return 'protection-changed';
      options.beforeWrite?.();
      try {
        await this.writeSessionUnlocked({ ...read.session, messages: [] });
        options.beforeIndexPurge?.();
        const dbRepository = await this.ensureDatabaseRepository();
        dbRepository?.deleteMessages(sessionId);
      } catch (error) {
        await this.restoreSessionBytesUnlocked(filePath, expected);
        throw error;
      }
      return 'cleared';
    });
  }

  /**
   * After a failed erase, put back the bytes the file held, unless it still
   * holds them. The caller holds the session lock. A restore that fails too
   * is logged and the erase error still propagates: the index then keeps the
   * turns, and the archive written before the erase keeps them as well.
   */
  private async restoreSessionBytesUnlocked(filePath: string, expected: Buffer): Promise<void> {
    try {
      const current = await fsPromises.readFile(filePath).catch(() => null);
      if (current && current.equals(expected)) return;
      await writeFileAtomic(filePath, expected, { mode: 0o600 });
    } catch (error) {
      logger.warn('[session-store] session erase failed and the session file could not be restored', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private decodeSessionFile(raw: string): SessionFileRead {
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return { state: 'unreadable', reason: 'invalid', error: 'invalid JSON' };
    }
    return this.decodeSessionRecord(data);
  }

  private decodeSessionRecord(data: unknown): SessionFileRead {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { state: 'unreadable', reason: 'invalid', error: 'session file is not an object' };
    }
    const record = data as Record<string, unknown>;
    if (typeof record.id !== 'string' || !record.id || typeof record.name !== 'string') {
      return { state: 'unreadable', reason: 'invalid', error: 'session id or name is invalid' };
    }
    if (!Array.isArray(record.messages)) {
      return { state: 'unreadable', reason: 'invalid', error: 'session messages are not an array' };
    }
    if (record.messages.some(message => !message || typeof message !== 'object' ||
        typeof message.type !== 'string' || typeof message.content !== 'string')) {
      return { state: 'unreadable', reason: 'invalid', error: 'session contains an invalid message' };
    }
    const persisted = record as unknown as PersistedSession;
    const createdAt = new Date(persisted.createdAt);
    const lastAccessedAt = new Date(persisted.lastAccessedAt);
    if (Number.isNaN(createdAt.getTime()) || Number.isNaN(lastAccessedAt.getTime())) {
      return { state: 'unreadable', reason: 'invalid', error: 'session timestamps are invalid' };
    }
    try {
      return {
        state: 'ok',
        session: {
          ...persisted,
          ...this.decodeContent(persisted),
          createdAt,
          lastAccessedAt,
        },
      };
    } catch (error) {
      if (error instanceof SessionDecryptionError) throw error;
      return {
        state: 'unreadable',
        reason: 'invalid',
        error: error instanceof Error ? error.message : 'unreadable',
      };
    }
  }

  async loadSession(sessionId: string): Promise<Session | null> {
    const read = await this.readSessionFileState(sessionId);
    if (read.state === 'ok') return read.session;
    if (read.state === 'absent') return null;
    if (read.reason === 'io') {
      throw new Error(read.error);
    }
    logger.warn(`[session-store] invalid session file (${read.error}): ${sessionId}`);
    return null;
  }

  /**
   * Update the current session with new messages
   */
  async updateCurrentSession(chatHistory: ChatEntry[], anthropicTranscript?: CodeBuddyMessage[]): Promise<void> {
    if (!this.currentSessionId || !this.autoSave) return;

    const sessionId = this.currentSessionId;
    if (this.conversation?.sessionId !== sessionId) this.conversation = { sessionId };
    // Held for the whole save: the store may move to another session meanwhile.
    const conversation = this.conversation;
    const own = this.convertChatEntriesToMessages(chatHistory);
    await this.mutateSession(sessionId, (session) => {
      const last = own.at(-1);
      if (last && anthropicTranscript) last.anthropicTranscript = structuredClone(anthropicTranscript);
      session.messages = this.withAdditionsOfOthers(session.messages, own, conversation.known);
      session.lastAccessedAt = new Date();
    }, () => {
      // Only once written: after a failure, the file still holds the previous
      // version. Still under the lock: the next change reads it.
      conversation.known = new Set(own.map(messageKey));
      if (this.conversation?.sessionId === sessionId) this.conversation.known = conversation.known;
    });
  }

  /**
   * The conversation replaces what it wrote or loaded before, so that a
   * correction, /clear or a compaction applies. A message that came another way
   * (phone, HTTP API, task checkpoint) is kept, at its date.
   */
  private withAdditionsOfOthers(
    saved: SessionMessage[], own: SessionMessage[], known: Set<string> | undefined,
  ): SessionMessage[] {
    const current = new Set(own.map(messageKey));
    // Unknown origin (a session made current some other way): the conversation is the whole of it.
    if (!known) return own;
    const merged = [...own];
    for (const message of saved) {
      const key = messageKey(message);
      if (known.has(key) || current.has(key)) continue;
      const at = Date.parse(message.timestamp);
      // Without a readable date, the comparison is false: the message goes to the end.
      const next = merged.findIndex((item) => Date.parse(item.timestamp) > at);
      merged.splice(next === -1 ? merged.length : next, 0, message);
    }
    return merged;
  }

  /**
   * Read, change and write a session under one lock. Reading before taking the
   * lock would let the later writer erase what the earlier one just added.
   * Returns null when the session does not exist. `written` runs after the
   * write, before the lock is released.
   */
  private async mutateSession(
    sessionId: string, change: (session: Session) => void, written?: () => void,
  ): Promise<Session | null> {
    // Asked without waiting: changes are queued in the order of the calls.
    if (!_fs.existsSync(this.getSessionFilePath(sessionId))) return null;
    return withSessionLock(this.getSessionFilePath(sessionId), async () => {
      const session = await this.loadSession(sessionId);
      if (!session) return null;
      change(session);
      await this.writeSessionUnlocked(session);
      written?.();
      return session;
    });
  }

  /** Change the name, description or metadata of a session. Undefined fields keep their value. */
  async updateSession(
    sessionId: string,
    data: { name?: string; description?: string; metadata?: Session['metadata'] },
  ): Promise<Session> {
    const updated = await this.mutateSession(sessionId, (session) => {
      Object.assign(session, Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)));
    });
    if (!updated) throw new Error(`Session not found: ${sessionId}`);
    return updated;
  }

  /** Append one message received through the HTTP API. */
  async addMessage(
    sessionId: string,
    message: { role: string; content: string; timestamp: string; metadata?: unknown },
  ): Promise<void> {
    const { role, content, timestamp, metadata } = message;
    const updated = await this.mutateSession(sessionId, (session) => {
      session.messages.push({ type: role, content, timestamp, metadata } as unknown as SessionMessage);
    });
    if (!updated) throw new Error(`Session not found: ${sessionId}`);
  }

  /**
   * Persist directional token usage and cost onto the current session JSON
   * so `buddy cost` can report real tokens instead of "unknown $0".
   */
  async attachUsageToCurrentSession(usage: SessionUsageSnapshot): Promise<void> {
    if (!this.currentSessionId || this.ephemeral) return;
    await this.mutateSession(this.currentSessionId, (session) => {
      session.provider = usage.provider;
      session.inputTokens = usage.inputTokens;
      session.outputTokens = usage.outputTokens;
      session.totalCost = usage.totalCost;
      session.turns = usage.turns;
      session.metadata = {
        ...session.metadata,
        tokenCount: usage.inputTokens + usage.outputTokens,
        totalCost: usage.totalCost,
        ...(usage.provider ? { provider: usage.provider } : {}),
      };
    });
  }

  /**
   * Add a message to the current session.
   *
   * The load→mutate→save sequence is wrapped in a single withSessionLock
   * call so two concurrent callers cannot overwrite each other's messages
   * (the previous implementation only locked inside saveSession, which left
   * the load→mutate window unprotected — two writers could both read the
   * same snapshot, each push their own message, and one save would silently
   * clobber the other).
   */
  async addMessageToCurrentSession(entry: ChatEntry): Promise<void> {
    if (!this.currentSessionId || !this.autoSave) return;

    const sessionId = this.currentSessionId;
    const filePath = this.getSessionFilePath(sessionId);
    // Nothing is awaited before the lock, here as in `mutateSession`: a message
    // added before a save must not be written after it (twice, or once cleared).
    if (!_fs.existsSync(filePath)) return;

    const untitled = await withSessionLock(filePath, async (): Promise<string | undefined> => {
      const session = await this.loadSession(sessionId);
      if (!session) return undefined;

      const message = this.convertChatEntryToMessage(entry);
      session.messages.push(message);
      session.lastAccessedAt = new Date();

      // Store in SQLite if enabled
      const dbRepository = await this.ensureDatabaseRepository();
      if (dbRepository && !this.shouldEncrypt(session)) {
        const dbMessage: Omit<DBMessage, 'id' | 'created_at'> = {
          session_id: sessionId,
          role: message.type === 'tool_result' ? 'tool' : message.type === 'tool_call' ? 'assistant' : message.type === 'reasoning' ? 'assistant' : message.type === 'plan_progress' ? 'assistant' : message.type === 'steer' ? 'user' : message.type === 'diff_preview' ? 'assistant' : message.type,
          content: message.content,
          tool_calls: message.toolCalls ?? (message.toolCall ? [message.toolCall] : message.toolCallName ? [{ name: message.toolCallName }] : undefined),
          metadata: { sessionMessage: message, ...(message.toolCallSuccess !== undefined ? { success: message.toolCallSuccess } : {}) },
        };
        dbRepository.addMessage(dbMessage);
      }

      // writeSessionUnlocked skips the lock because we are already inside it.
      await this.writeSessionUnlocked(session);
      if (this.conversation?.sessionId === sessionId) this.conversation.known?.add(messageKey(message));
      const firstOfUser = entry.type === 'user' && session.messages.filter(m => m.type === 'user').length === 1;
      return firstOfUser && !this.shouldEncrypt(session) ? session.name : undefined;
    });
    if (untitled === undefined) return;

    // Auto-generate the title from the first user message, outside the lock: a
    // model may write it. A name given meanwhile is kept.
    try {
      const { generateSessionTitle } = await import('../utils/conversation-title.js');
      const title = await generateSessionTitle(entry.content);
      if (title && title !== 'New conversation') {
        await this.mutateSession(sessionId, (session) => {
          if (session.name === untitled) session.name = title;
        });
      }
    } catch { /* title generation optional */ }
  }

  /**
   * Convert ChatEntry to SessionMessage
   */
  private convertChatEntryToMessage(entry: ChatEntry): SessionMessage {
    return {
      type: entry.type,
      content: entry.content,
      timestamp: entry.timestamp.toISOString(),
      toolCallName: entry.toolCall?.function?.name,
      toolCallSuccess: entry.toolResult?.success,
      ...(entry.toolCall ? { toolCall: entry.toolCall } : {}),
      ...(entry.toolCalls ? { toolCalls: entry.toolCalls } : {}),
      ...(entry.toolResult ? { toolResult: entry.toolResult } : {}),
      ...(entry.truncated !== undefined ? { truncated: entry.truncated } : {}),
    };
  }

  /**
   * Convert ChatEntry array to SessionMessage array
   */
  private convertChatEntriesToMessages(entries: ChatEntry[]): SessionMessage[] {
    return entries.map(entry => this.convertChatEntryToMessage(entry));
  }

  /**
   * Convert SessionMessage array back to ChatEntry array
   */
  convertMessagesToChatEntries(messages: SessionMessage[]): ChatEntry[] {
    return messages.map((msg, idx) => ({
      type: msg.type,
      content: msg.content,
      timestamp: new Date(msg.timestamp),
      toolCall: msg.toolCall ?? (msg.toolCallName ? {
        id: `restored_${Date.now()}_${idx}`,
        type: 'function' as const,
        function: {
          name: msg.toolCallName,
          arguments: '{}'
        }
      } : undefined),
      ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
      ...(msg.truncated !== undefined ? { truncated: msg.truncated } : {}),
      toolResult: msg.toolResult ?? (msg.toolCallSuccess !== undefined ? {
        success: msg.toolCallSuccess
      } : undefined)
    }));
  }

  /**
   * List all saved sessions
   */
  listSessions(): Session[] {
    return this.readSessionsFromDiskSync();
  }

  /**
   * Get recent sessions
   */
  async getRecentSessions(count: number = 10): Promise<Session[]> {
    const sessions = await this.listSessions();
    return sessions.slice(0, count);
  }

  /**
   * Delete a session
   */
  async deleteSession(sessionId: string): Promise<boolean> {
    if (!isSafeSessionId(sessionId, this.sessionsDir)) return false;
    const filePath = this.getSessionFilePath(sessionId);

    try {
      await fsPromises.access(filePath);
      await withSessionLock(filePath, async () => {
        await fsPromises.unlink(filePath);
        await this.forgetSessionInDatabase(sessionId);
      });

      if (this.currentSessionId === sessionId) {
        this.currentSessionId = null;
      }

      return true;
    } catch {
      return false;
    }
  }

  /** Remove the indexed copy, so search cannot bring a deleted session back. */
  private async forgetSessionInDatabase(sessionId: string): Promise<void> {
    if (!this.config.useSQLite) return;
    try {
      (await this.ensureDatabaseRepository())?.deleteSession(sessionId);
    } catch (error) {
      logger.warn('[session-store] Deleted session could not be removed from the search database', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Delete saved sessions last used more than `days` days before `now`.
   * The current session and unreadable files are never touched, and each
   * deletion re-reads the file under its lock so a session another process
   * resumed meanwhile is kept. Returns the deleted ids.
   */
  async pruneSessionsOlderThan(days: number, now: Date = new Date()): Promise<string[]> {
    if (!Number.isFinite(days) || days <= 0) return [];
    const cutoff = now.getTime() - days * 24 * 60 * 60 * 1000;
    const pruned: string[] = [];
    for (const candidate of this.listSessions()) {
      if (candidate.id === this.currentSessionId || candidate.lastAccessedAt.getTime() >= cutoff) continue;
      if (!isSafeSessionId(candidate.id, this.sessionsDir)) continue;
      const filePath = this.getSessionFilePath(candidate.id);
      const deleted = await withSessionLock(filePath, async () => {
        const fresh = this.loadSessionFromDiskSync(candidate.id);
        if (!fresh || fresh.lastAccessedAt.getTime() >= cutoff) return false;
        await fsPromises.unlink(filePath);
        await this.forgetSessionInDatabase(candidate.id);
        return true;
      }).catch(() => false);
      if (deleted) pruned.push(candidate.id);
    }
    return pruned;
  }

  /**
   * Clean up old sessions (keep only MAX_SESSIONS most recent)
   */
  async cleanupOldSessions(): Promise<number> {
    const sessions = await this.listSessions();
    let deleted = 0;

    if (sessions.length > MAX_SESSIONS) {
      const sessionsToDelete = sessions.slice(MAX_SESSIONS);

      for (const session of sessionsToDelete) {
        if (await this.deleteSession(session.id)) {
          deleted++;
        }
      }
    }

    return deleted;
  }

  /**
   * Export session to Markdown
   */
  async exportToMarkdown(sessionId: string): Promise<string | null> {
    const session = await this.loadSession(sessionId);
    if (!session) return null;

    const lines: string[] = [
      `# ${session.name}`,
      '',
      `**Created:** ${session.createdAt.toLocaleString()}`,
      `**Last Accessed:** ${session.lastAccessedAt.toLocaleString()}`,
      `**Working Directory:** ${session.workingDirectory}`,
      `**Model:** ${session.model}`,
      '',
      '---',
      ''
    ];

    for (const message of session.messages) {
      const time = new Date(message.timestamp).toLocaleTimeString();

      if (message.type === 'user') {
        lines.push(`## User (${time})`);
        lines.push('');
        lines.push(message.content);
        lines.push('');
      } else if (message.type === 'assistant') {
        lines.push(`## Assistant (${time})`);
        lines.push('');
        lines.push(message.content);
        lines.push('');
      } else if (message.type === 'tool_result') {
        const status = message.toolCallSuccess ? '✅' : '❌';
        lines.push(`### Tool: ${message.toolCallName || 'unknown'} ${status}`);
        lines.push('');
        lines.push('```');
        lines.push(message.content.slice(0, 500));
        if (message.content.length > 500) {
          lines.push('... [truncated]');
        }
        lines.push('```');
        lines.push('');
      }
    }

    return lines.join('\n');
  }

  /**
   * Save session export to file
   */
  async exportSessionToFile(sessionId: string, outputPath?: string): Promise<string | null> {
    const markdown = await this.exportToMarkdown(sessionId);
    if (!markdown) return null;

    const session = await this.loadSession(sessionId);
    if (!session) return null;

    const fileName = outputPath || `codebuddy-session-${session.id.slice(0, 8)}.md`;
    const fullPath = path.resolve(process.cwd(), fileName);

    await fsPromises.writeFile(fullPath, markdown);
    return fullPath;
  }

  /**
   * Export session to JSON format
   */
  async exportToJson(sessionId: string): Promise<string | null> {
    const session = await this.loadSession(sessionId);
    if (!session) return null;

    const exportData = {
      format: 'code-buddy-session',
      version: '1.0',
      exportedAt: new Date().toISOString(),
      session: {
        id: session.id,
        name: session.name,
        workingDirectory: session.workingDirectory,
        model: session.model,
        createdAt: session.createdAt.toISOString(),
        lastAccessedAt: session.lastAccessedAt.toISOString(),
        metadata: session.metadata,
      },
      messages: session.messages,
      statistics: {
        totalMessages: session.messages.length,
        userMessages: session.messages.filter(m => m.type === 'user').length,
        assistantMessages: session.messages.filter(m => m.type === 'assistant').length,
        toolCalls: session.messages.filter(m => m.type === 'tool_call' || m.type === 'tool_result').length,
        successfulToolCalls: session.messages.filter(m => m.toolCallSuccess === true).length,
        failedToolCalls: session.messages.filter(m => m.toolCallSuccess === false).length,
      },
    };

    return JSON.stringify(exportData, null, 2);
  }

  /**
   * Export session to HTML format with syntax highlighting
   */
  async exportToHtml(sessionId: string): Promise<string | null> {
    const session = await this.loadSession(sessionId);
    if (!session) return null;

    const escapeHtml = (text: string): string => {
      return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    };

    // Highlight code blocks in content
    const highlightCodeBlocks = (content: string): string => {
      // Match code blocks with language specification
      return content.replace(/```(\w+)?\n([\s\S]*?)```/g, (_, lang, code) => {
        const language = lang || 'text';
        return `<pre class="code-block" data-language="${language}"><code class="language-${language}">${escapeHtml(code.trim())}</code></pre>`;
      });
    };

    const css = `
      :root {
        --bg-primary: #1a1a2e;
        --bg-secondary: #16213e;
        --bg-tertiary: #0f3460;
        --text-primary: #e4e4e4;
        --text-secondary: #a4a4a4;
        --accent-user: #00d9ff;
        --accent-assistant: #00ff88;
        --accent-tool: #ff9f43;
        --accent-error: #ff6b6b;
        --accent-success: #2ed573;
      }
      * { box-sizing: border-box; }
      body {
        font-family: 'SF Mono', 'Fira Code', Monaco, Consolas, monospace;
        background: var(--bg-primary);
        color: var(--text-primary);
        max-width: 900px;
        margin: 0 auto;
        padding: 20px;
        line-height: 1.6;
      }
      h1, h2, h3 { color: var(--accent-assistant); }
      .metadata {
        background: var(--bg-secondary);
        border-radius: 8px;
        padding: 16px;
        margin-bottom: 24px;
        border-left: 4px solid var(--accent-assistant);
      }
      .metadata p { margin: 8px 0; }
      .metadata strong { color: var(--accent-user); }
      .message {
        background: var(--bg-secondary);
        border-radius: 8px;
        padding: 16px;
        margin-bottom: 16px;
        position: relative;
      }
      .message.user { border-left: 4px solid var(--accent-user); }
      .message.assistant { border-left: 4px solid var(--accent-assistant); }
      .message.tool_call, .message.tool_result { border-left: 4px solid var(--accent-tool); }
      .message.tool_result.success { border-left-color: var(--accent-success); }
      .message.tool_result.failure { border-left-color: var(--accent-error); }
      .role-badge {
        display: inline-block;
        padding: 4px 12px;
        border-radius: 12px;
        font-size: 0.85em;
        font-weight: bold;
        margin-bottom: 8px;
      }
      .role-badge.user { background: var(--accent-user); color: var(--bg-primary); }
      .role-badge.assistant { background: var(--accent-assistant); color: var(--bg-primary); }
      .role-badge.tool { background: var(--accent-tool); color: var(--bg-primary); }
      .timestamp {
        position: absolute;
        top: 12px;
        right: 16px;
        font-size: 0.75em;
        color: var(--text-secondary);
      }
      .content {
        white-space: pre-wrap;
        word-wrap: break-word;
        margin-top: 8px;
      }
      .code-block {
        background: var(--bg-tertiary);
        border-radius: 6px;
        padding: 12px;
        overflow-x: auto;
        margin: 12px 0;
        position: relative;
      }
      .code-block::before {
        content: attr(data-language);
        position: absolute;
        top: 4px;
        right: 8px;
        font-size: 0.7em;
        color: var(--text-secondary);
        text-transform: uppercase;
      }
      .code-block code {
        font-family: inherit;
        font-size: 0.9em;
      }
      .statistics {
        background: var(--bg-tertiary);
        border-radius: 8px;
        padding: 16px;
        margin-top: 32px;
      }
      .statistics h3 { margin-top: 0; }
      .stat-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
        gap: 12px;
      }
      .stat-item {
        background: var(--bg-secondary);
        padding: 12px;
        border-radius: 6px;
        text-align: center;
      }
      .stat-value {
        font-size: 1.5em;
        font-weight: bold;
        color: var(--accent-user);
      }
      .stat-label { font-size: 0.85em; color: var(--text-secondary); }
      footer {
        text-align: center;
        margin-top: 32px;
        color: var(--text-secondary);
        font-size: 0.85em;
      }
    `;

    const lines: string[] = [];
    lines.push('<!DOCTYPE html>');
    lines.push('<html lang="en">');
    lines.push('<head>');
    lines.push('  <meta charset="UTF-8">');
    lines.push('  <meta name="viewport" content="width=device-width, initial-scale=1.0">');
    lines.push(`  <title>${escapeHtml(session.name)} - Code Buddy Session</title>`);
    lines.push(`  <style>${css}</style>`);
    lines.push('</head>');
    lines.push('<body>');

    // Header
    lines.push(`  <h1>${escapeHtml(session.name)}</h1>`);

    // Metadata
    lines.push('  <div class="metadata">');
    lines.push(`    <p><strong>Session ID:</strong> ${escapeHtml(session.id)}</p>`);
    lines.push(`    <p><strong>Created:</strong> ${session.createdAt.toLocaleString()}</p>`);
    lines.push(`    <p><strong>Last Accessed:</strong> ${session.lastAccessedAt.toLocaleString()}</p>`);
    lines.push(`    <p><strong>Working Directory:</strong> ${escapeHtml(session.workingDirectory)}</p>`);
    lines.push(`    <p><strong>Model:</strong> ${escapeHtml(session.model)}</p>`);
    lines.push('  </div>');

    // Messages
    lines.push('  <h2>Conversation</h2>');
    for (const message of session.messages) {
      const successClass = message.toolCallSuccess === true ? ' success' : message.toolCallSuccess === false ? ' failure' : '';
      lines.push(`  <div class="message ${message.type}${successClass}">`);

      // Timestamp
      const time = new Date(message.timestamp).toLocaleTimeString();
      lines.push(`    <span class="timestamp">${time}</span>`);

      // Role badge
      let roleText = message.type.charAt(0).toUpperCase() + message.type.slice(1).replace('_', ' ');
      let roleClass = message.type === 'tool_call' || message.type === 'tool_result' ? 'tool' : message.type;
      if (message.toolCallName) {
        roleText = `Tool: ${message.toolCallName}`;
      }
      lines.push(`    <span class="role-badge ${roleClass}">${roleText}</span>`);

      // Content with highlighted code blocks
      const processedContent = highlightCodeBlocks(escapeHtml(message.content));
      lines.push(`    <div class="content">${processedContent}</div>`);

      lines.push('  </div>');
    }

    // Statistics
    const stats = {
      total: session.messages.length,
      user: session.messages.filter(m => m.type === 'user').length,
      assistant: session.messages.filter(m => m.type === 'assistant').length,
      toolSuccess: session.messages.filter(m => m.toolCallSuccess === true).length,
      toolFail: session.messages.filter(m => m.toolCallSuccess === false).length,
    };

    lines.push('  <div class="statistics">');
    lines.push('    <h3>Session Statistics</h3>');
    lines.push('    <div class="stat-grid">');
    lines.push(`      <div class="stat-item"><div class="stat-value">${stats.total}</div><div class="stat-label">Total Messages</div></div>`);
    lines.push(`      <div class="stat-item"><div class="stat-value">${stats.user}</div><div class="stat-label">User Messages</div></div>`);
    lines.push(`      <div class="stat-item"><div class="stat-value">${stats.assistant}</div><div class="stat-label">Assistant Responses</div></div>`);
    lines.push(`      <div class="stat-item"><div class="stat-value">${stats.toolSuccess}</div><div class="stat-label">Successful Tools</div></div>`);
    lines.push(`      <div class="stat-item"><div class="stat-value">${stats.toolFail}</div><div class="stat-label">Failed Tools</div></div>`);
    lines.push('    </div>');
    lines.push('  </div>');

    // Footer
    lines.push('  <footer>');
    lines.push(`    <p>Exported from Code Buddy on ${new Date().toLocaleString()}</p>`);
    lines.push('  </footer>');
    lines.push('</body>');
    lines.push('</html>');

    return lines.join('\n');
  }

  /**
   * Export session to file with specified format
   */
  async exportSessionToFileWithFormat(
    sessionId: string,
    format: 'markdown' | 'json' | 'html',
    outputPath?: string
  ): Promise<string | null> {
    let content: string | null;
    let extension: string;

    switch (format) {
      case 'json':
        content = await this.exportToJson(sessionId);
        extension = 'json';
        break;
      case 'html':
        content = await this.exportToHtml(sessionId);
        extension = 'html';
        break;
      case 'markdown':
      default:
        content = await this.exportToMarkdown(sessionId);
        extension = 'md';
        break;
    }

    if (!content) return null;

    const session = await this.loadSession(sessionId);
    if (!session) return null;

    const fileName = outputPath || `codebuddy-session-${session.id.slice(0, 8)}.${extension}`;
    const fullPath = path.resolve(process.cwd(), fileName);

    await fsPromises.writeFile(fullPath, content);
    return fullPath;
  }

  /**
   * Stop writing to the current session without touching its file. The next
   * session creation starts a new one (used by `/clear`, whose saved
   * conversation must not be overwritten by the fresh one).
   */
  detachCurrentSession(): void {
    this.currentSessionId = null;
  }

  /**
   * Resume a session (set as current)
   */
  async resumeSession(sessionId: string): Promise<Session | null> {
    const session = await this.mutateSession(sessionId, (item) => {
      item.lastAccessedAt = new Date();
    });
    if (session) {
      this.currentSessionId = sessionId;
      this.conversation = { sessionId, known: new Set(session.messages.map(messageKey)) };
    }
    return session;
  }

  /**
   * Get the current session ID
   */
  getCurrentSessionId(): string | null {
    return this.currentSessionId;
  }

  /**
   * Get the current session
   */
  async getCurrentSession(): Promise<Session | null> {
    if (!this.currentSessionId) return null;
    return this.loadSession(this.currentSessionId);
  }

  // =========================================================================
  // Task State Persistence (Phase 4 - Cross-session continuity)
  // =========================================================================

  /**
   * Save task state for cross-session continuity
   */
  async saveTaskState(taskState: Record<string, unknown>): Promise<void> {
    if (!this.currentSessionId) return;

    const stateMessage: SessionMessage = {
      type: 'plan_progress',
      content: 'Task state checkpoint',
      timestamp: new Date().toISOString(),
      taskState,
    };

    await this.mutateSession(this.currentSessionId, (session) => {
      session.messages.push(stateMessage);
    });
  }

  /**
   * Load the most recent task state from the current session
   */
  async loadTaskState(): Promise<Record<string, unknown> | null> {
    const session = await this.getCurrentSession();
    if (!session) return null;

    // Find last message with taskState, scanning from end
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const message = session.messages[i];
      if (message?.taskState) {
        return message.taskState;
      }
    }
    return null;
  }

  /**
   * Set auto-save mode
   */
  setAutoSave(enabled: boolean): void {
    this.autoSave = enabled;
  }

  /**
   * Check if auto-save is enabled
   */
  isAutoSaveEnabled(): boolean {
    return this.autoSave;
  }

  /**
   * Set ephemeral mode - when enabled, sessions are not persisted to disk.
   * Useful for one-off queries where persistence is unnecessary.
   */
  setEphemeral(flag: boolean): void {
    this.ephemeral = flag;
  }

  /**
   * Check if ephemeral mode is enabled
   */
  isEphemeral(): boolean {
    return this.ephemeral;
  }

  /**
   * Format session for display. Defensive against legacy/corrupted
   * sessions on disk where id, name, messages, or lastAccessedAt may
   * be missing — display layer must never crash on bad fixture data.
   */
  formatSession(session: Session): string {
    const id = typeof session.id === 'string' ? session.id : '????????';
    const name = session.name ?? '(unnamed)';
    const messageCount = Array.isArray(session.messages) ? session.messages.length : 0;
    const lastAccessed =
      session.lastAccessedAt instanceof Date && !Number.isNaN(session.lastAccessedAt.getTime())
        ? session.lastAccessedAt
        : null;
    const date = lastAccessed?.toLocaleDateString() ?? '(no date)';
    const time = lastAccessed?.toLocaleTimeString() ?? '';
    return `[${id.slice(0, 8)}] ${name} - ${messageCount} messages - ${date} ${time}`.trimEnd();
  }

  /**
   * Format session list for display
   */
  formatSessionList(): string {
    const sessions = this.getRecentSessionsSync(10);

    if (sessions.length === 0) {
      return 'No saved sessions.';
    }

    const header = 'Recent Sessions:\n' + '─'.repeat(50) + '\n';
    const list = sessions
      .map((s, index) => `${index + 1}. ${this.formatSession(s)}`)
      .join('\n');

    return header + list;
  }

  /**
   * Synchronous recent session listing for legacy call sites that expect
   * immediate string output.
   */
  private getRecentSessionsSync(count: number): Session[] {
    return this.readSessionsFromDiskSync().slice(0, count);
  }

  /**
   * Synchronous session loading from disk.
   */
  private readSessionsFromDiskSync(): Session[] {
    const sessionsDir = this.sessionsDir;

    try {
      if (!_fs.existsSync(sessionsDir)) {
        _fs.mkdirSync(sessionsDir, { recursive: true });
        return [];
      }

      const fileNames = _fs.readdirSync(sessionsDir);
      const sessions: Session[] = [];

      for (const fileName of fileNames) {
        if (!fileName.endsWith('.json')) {
          continue;
        }

        const filePath = path.join(sessionsDir, fileName);

        try {
          const data = readJsonAtomicSync<Record<string, unknown> | null>(filePath, null, {
            mode: 0o600,
            isValid: (value): value is Record<string, unknown> => Boolean(
              value && typeof value === 'object' && !Array.isArray(value),
            ),
          });
          if (data && typeof data.id === 'string') {
            const decoded = this.decodeSessionRecord(data);
            if (decoded.state === 'ok') sessions.push(decoded.session);
            else if (decoded.state === 'unreadable') {
              logger.warn(`[session-store] invalid session file (${decoded.error}): ${fileName}`);
            }
          }
        } catch {
          // Skip malformed or inaccessible session files
        }
      }

      return sessions.sort((a, b) => b.lastAccessedAt.getTime() - a.lastAccessedAt.getTime());
    } catch {
      return [];
    }
  }

  private loadSessionFromDiskSync(sessionId: string): Session | null {
    if (!isSafeSessionId(sessionId, this.sessionsDir)) return null;
    const filePath = this.getSessionFilePath(sessionId);

    try {
      const data = readJsonAtomicSync<Record<string, unknown> | null>(filePath, null, {
        mode: 0o600,
        isValid: (value): value is Record<string, unknown> => Boolean(
          value && typeof value === 'object' && !Array.isArray(value),
        ),
      });
      const decoded = this.decodeSessionRecord(data);
      return decoded.state === 'ok' ? decoded.session : null;
    } catch (error) {
      if (error instanceof SessionDecryptionError) throw error;
      return null;
    }
  }

  private convertDatabaseSession(session: DBSession): Session {
    const messages = this.dbRepository
      ? this.dbRepository.getMessages(session.id, 500).map(message => this.convertDatabaseMessage(message))
      : [];

    return {
      id: session.id,
      name: session.name || session.id,
      workingDirectory: session.project_path || process.cwd(),
      model: session.model || 'unknown',
      messages,
      createdAt: new Date(session.created_at),
      lastAccessedAt: new Date(session.updated_at),
      metadata: session.metadata as SessionMetadata | undefined,
    };
  }

  private convertDatabaseMessage(message: DBMessage): SessionMessage {
    const stored = message.metadata?.sessionMessage;
    if (stored && typeof stored === 'object' && 'type' in stored && 'content' in stored && 'timestamp' in stored) {
      return stored as SessionMessage;
    }
    const type = message.role === 'tool'
      ? 'tool_result'
      : message.role === 'system'
        ? 'assistant'
        : message.role;

    return {
      type,
      content: message.content || '',
      timestamp: message.created_at || new Date().toISOString(),
      toolCallName: Array.isArray(message.tool_calls) && message.tool_calls.length > 0
        ? (message.tool_calls[0] as { name?: string }).name
        : undefined,
      toolCallSuccess: typeof message.metadata?.success === 'boolean'
        ? message.metadata.success
        : undefined,
    };
  }

  /**
   * Get session file path
   */
  private getSessionFilePath(sessionId: string): string {
    if (!isSafeSessionId(sessionId, this.sessionsDir)) {
      throw new Error(`Invalid session id (resolves outside the sessions directory): ${JSON.stringify(sessionId)}`);
    }
    const portable = path.join(this.sessionsDir, portableSessionFilename(sessionId));
    const legacy = path.join(this.sessionsDir, `${sessionId}.json`);
    if (portable !== legacy) {
      // Existing Linux paths (including nested relay URLs) and safe Windows
      // names stay usable. Check identity so a literal percent sequence cannot
      // alias the new encoding of another id.
      const legacyAllowed = process.platform !== 'win32' ||
        (!/[<>:"/\\|?*]/.test(sessionId) && Array.from(sessionId).every(char => char.charCodeAt(0) >= 32) &&
          !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(sessionId));
      if (legacyAllowed) {
        try {
          const record = JSON.parse(_fs.readFileSync(legacy, 'utf8'));
          if (typeof record?.id !== 'string' || record.id === sessionId) return legacy;
        } catch (error) {
          // Preserve corruption/permission errors: an unreadable old session
          // must never look absent simply because its filename is not encoded.
          if (!['ENOENT', 'ENOTDIR'].includes(nodeErrorCode(error) ?? '')) return legacy;
        }
      }
      if (_fs.existsSync(portable)) {
        let savedId: unknown;
        try { savedId = JSON.parse(_fs.readFileSync(portable, 'utf8')).id; } catch { /* handled by reader */ }
        if (typeof savedId === 'string' && savedId !== sessionId) {
          throw new Error('Session filename conflicts with a different legacy session id');
        }
      }
    }
    return portable;
  }

  /**
   * Generate a unique session ID
   */
  private generateSessionId(): string {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 8);
    return `session_${timestamp}_${random}`;
  }

  /**
   * Search sessions by content
   */
  async searchSessions(query: string): Promise<Session[]> {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return [];
    }

    if (this.config.useSQLite) {
      const databaseMatches = await this.searchSessionsInDatabase(trimmedQuery);
      if (databaseMatches.length > 0) {
        return databaseMatches;
      }
    }

    const sessions = await this.listSessions();
    const lowerQuery = trimmedQuery.toLowerCase();
    const matches: Session[] = [];

    for (const session of sessions) {
      const match = this.findJsonSearchMatch(session, lowerQuery);
      if (match) {
        matches.push(this.withSearchMetadata(session, match));
      }
    }

    return matches;
  }

  private async searchSessionsInDatabase(query: string): Promise<Session[]> {
    const dbRepository = await this.ensureDatabaseRepository();
    if (!dbRepository) {
      return [];
    }

    try {
      const results = dbRepository.searchMessages(query, { limit: MAX_SESSIONS });
      const seen = new Set<string>();
      const sessions: Session[] = [];

      for (const result of results) {
        if (seen.has(result.session.id)) {
          continue;
        }

        seen.add(result.session.id);
        const diskSession = this.loadSessionFromDiskSync(result.session.id);
        const session = diskSession ?? this.convertDatabaseSession(result.session);
        sessions.push(
          this.withSearchMetadata(session, {
            snippet: result.snippet,
            role: result.message.role,
            score: result.score,
            messageId: result.message.id,
            parentSessionId: result.session.parent_session_id,
          }),
        );
      }

      return sessions;
    } catch (error) {
      logger.debug('[session-store] SQLite session search failed; falling back to JSON scan', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  private findJsonSearchMatch(
    session: Session,
    lowerQuery: string,
  ): {
    snippet: string;
    role?: string;
    messageId?: number;
  } | null {
    const name = typeof session.name === 'string' ? session.name : '';
    if (name.toLowerCase().includes(lowerQuery)) {
      return { snippet: name, role: 'session' };
    }

    const messages = Array.isArray(session.messages) ? session.messages : [];
    const messageIndex = messages.findIndex((msg) =>
      typeof msg?.content === 'string' &&
      msg.content.toLowerCase().includes(lowerQuery)
    );
    if (messageIndex < 0) return null;

    const message = messages[messageIndex];
    if (!message) return null;
    const content = typeof message.content === 'string' ? message.content : '';
    return {
      snippet: this.buildPlainSnippet(content, lowerQuery),
      role: typeof message.type === 'string' ? message.type : undefined,
      messageId: messageIndex + 1,
    };
  }

  private buildPlainSnippet(content: string, lowerQuery: string): string {
    const normalized = content.replace(/\s+/g, ' ').trim();
    const idx = normalized.toLowerCase().indexOf(lowerQuery);
    if (idx < 0) return normalized.slice(0, 180);
    const start = Math.max(0, idx - 60);
    const end = Math.min(normalized.length, idx + lowerQuery.length + 60);
    const prefix = start > 0 ? '...' : '';
    const suffix = end < normalized.length ? '...' : '';
    return `${prefix}${normalized.slice(start, end)}${suffix}`;
  }

  private withSearchMetadata(
    session: Session,
    match: {
      snippet: string;
      role?: string;
      score?: number;
      messageId?: number;
      parentSessionId?: string;
    },
  ): Session {
    const sessionMetadata = session.metadata && typeof session.metadata === 'object'
      ? session.metadata
      : undefined;
    const parentSessionId = match.parentSessionId ?? sessionMetadata?.parentSessionId;
    return {
      ...session,
      metadata: {
        ...sessionMetadata,
        ...(parentSessionId ? { parentSessionId } : {}),
        searchSnippet: match.snippet.replace(/\s+/g, ' ').trim(),
        ...(match.role ? { searchRole: match.role } : {}),
        ...(typeof match.score === 'number' ? { searchScore: match.score } : {}),
        ...(typeof match.messageId === 'number' ? { searchMessageId: match.messageId } : {}),
      },
    };
  }

  /**
   * Get the most recent session
   */
  async getLastSession(): Promise<Session | null> {
    const sessions = await this.listSessions();
    return sessions[0] ?? null;
  }

  /**
   * Resume the last session
   */
  async resumeLastSession(): Promise<Session | null> {
    const lastSession = await this.getLastSession();
    if (lastSession) {
      return this.resumeSession(lastSession.id);
    }
    return null;
  }

  /**
   * Continue from last response (get last session and last message)
   */
  async continueLastSession(): Promise<{ session: Session; lastUserMessage: string } | null> {
    const session = await this.resumeLastSession();
    if (!session) return null;

    // Find the last user message
    const lastUserMessage = [...session.messages]
      .reverse()
      .find(m => m.type === 'user');

    return {
      session,
      lastUserMessage: lastUserMessage?.content || ''
    };
  }

  /**
   * Get session by partial ID match
   */
  async getSessionByPartialId(partialId: string): Promise<Session | null> {
    const sessions = await this.listSessions();
    const match = sessions.find(s =>
      s.id.includes(partialId) || s.id.startsWith(partialId)
    );
    return match || null;
  }

  /**
   * Clone a session (for branching conversations)
   */
  async cloneSession(sessionId: string, newName?: string, metadata?: Session['metadata']): Promise<Session | null> {
    const original = await this.loadSession(sessionId);
    if (!original) return null;

    return this.saveCopy({
      ...original,
      name: newName || `${original.name} (copy)`,
      messages: [...original.messages],
      metadata: {
        ...original.metadata,
        parentSessionId: sessionId,
        clonedFrom: sessionId,
        ...metadata,
      }
    }, sessionId);
  }

  /** Save `session` as a new one made from another, and index it for the search. */
  async saveCopy(session: Session, parentSessionId: string): Promise<Session> {
    const now = new Date();
    const copy: Session = { ...session, id: this.generateSessionId(), createdAt: now, lastAccessedAt: now };
    await this.saveSession(copy);
    await this.persistDatabaseSessionSnapshot(copy, parentSessionId);
    return copy;
  }

  /**
   * Branch session at a specific message index
   */
  async branchSession(
    sessionId: string, atMessageIndex: number, newName?: string, metadata?: Session['metadata'],
  ): Promise<Session | null> {
    const original = await this.loadSession(sessionId);
    if (!original) return null;

    const branchedMessages = original.messages.slice(0, atMessageIndex + 1);

    return this.saveCopy({
      ...original,
      name: newName || `${original.name} (branch)`,
      messages: branchedMessages,
      metadata: {
        ...original.metadata,
        parentSessionId: sessionId,
        branchedFrom: sessionId,
        branchedAt: atMessageIndex,
        ...metadata,
      }
    }, sessionId);
  }

  private async persistDatabaseSessionSnapshot(session: Session, parentSessionId?: string): Promise<void> {
    const dbRepository = await this.ensureDatabaseRepository();
    if (!dbRepository || this.shouldEncrypt(session)) {
      return;
    }

    try {
      if (dbRepository.getSessionById(session.id)) {
        return;
      }

      dbRepository.createSession({
        id: session.id,
        parent_session_id: parentSessionId,
        project_path: session.workingDirectory,
        name: session.name,
        model: session.model,
        metadata: session.metadata,
      });

      for (const message of session.messages) {
        dbRepository.addMessage({
          session_id: session.id,
          role: message.type === 'tool_result' ? 'tool' : message.type === 'user' ? 'user' : 'assistant',
          content: message.content,
          tool_calls: message.toolCalls ?? (message.toolCall ? [message.toolCall] : message.toolCallName ? [{ name: message.toolCallName }] : undefined),
          metadata: { sessionMessage: message, ...(message.toolCallSuccess !== undefined ? { success: message.toolCallSuccess } : {}) },
        });
      }
    } catch (error) {
      logger.debug('[session-store] SQLite session lineage persistence failed', {
        sessionId: session.id,
        parentSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Format help for session commands
   */
  formatHelp(): string {
    return `
Session Management Commands:

  /sessions           List recent sessions
  /session <id>       Resume a specific session
  /session last       Resume the last session
  /session continue   Continue from last response
  /session export     Export current session to markdown
  /session delete <id> Delete a session
  /session clone <id> Clone a session
  /session branch <n> Branch at message index n
  /session search <q> Search sessions by content

CLI Flags:
  --resume            Resume the last session
  --continue          Continue from last response
  --session <id>      Load a specific session

Examples:
  codebuddy --resume
  codebuddy --session abc123
  /session clone abc123 "My experiment"
`;
  }
}

// Singleton instance
let sessionStoreInstance: SessionStore | null = null;

export function getSessionStore(): SessionStore {
  if (!sessionStoreInstance) {
    sessionStoreInstance = new SessionStore();
  }
  return sessionStoreInstance;
}

export function resetSessionStore(): void {
  sessionStoreInstance = null;
}
