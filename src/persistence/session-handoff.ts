/**
 * GUI → terminal session handoff (comparatif plan P6).
 *
 * Converts a text conversation (e.g. a Cowork session) into the CLI session
 * store format so `buddy --resume <id>` continues it in the terminal.
 *
 * Contract:
 * - only user/assistant TEXT turns are exported (no tool payloads, attachments
 *   or system/context blocks);
 * - every turn goes through the data-redaction engine; secrets become
 *   placeholders and are counted, never copied;
 * - the file is written atomically with mode 0600 in the CLI sessions dir
 *   (CODEBUDDY_SESSIONS_DIR or the profile's sessions directory); the id is deterministic
 *   (`cowork-<source id>`) so a later export refreshes the same terminal session;
 * - a copy the terminal has continued is never overwritten nor merged: the new
 *   version goes to `cowork-<source id>.2` (then `.3`, ...);
 * - the returned command carries no credential.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDataRedactionEngine } from '../security/data-redaction.js';
import { readJsonAtomicSyncReadOnly, writeJsonAtomic } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import { getCliSessionsDir as cliSessionsDir } from '../utils/codebuddy-home.js';
import { decryptSessionContent, encryptSessionContent } from './session-content.js';
import { withSessionLock } from './session-lock.js';

export interface HandoffTurn {
  role: string;
  text: string;
  timestamp?: number | string;
}

export interface HandoffInput {
  source: 'cowork';
  sourceId: string;
  name: string;
  workingDirectory?: string;
  model?: string;
  createdAt?: number | string;
  /** Cowork intelligence profile, so the CLI copy stays scoped to it. */
  profile?: string;
  turns: HandoffTurn[];
}

export interface HandoffResult {
  id: string;
  path: string;
  command: string;
  messageCount: number;
  redactions: number;
  /** Set when an earlier copy was left untouched because the terminal continued it. */
  keptTerminalCopy?: string;
}

const MAX_TURN_CHARS = 200_000;
const MAX_COPIES = 1000;

type Turn = { type: string; content: unknown };
const turnKey = (turn: Turn): string => JSON.stringify([turn.type, turn.content]);
const turnsDigest = (turns: Turn[]): string =>
  createHash('sha256').update(turns.map(turnKey).join('\n')).digest('hex');

interface StoredCopy {
  encrypted?: boolean;
  messages?: unknown;
  metadata?: { handoffSourceId?: string; handoffTurns?: string };
}

/**
 * Whether the file can take the new version without losing anything: it is the
 * copy of this source and either holds exactly what a handoff wrote, or only the
 * beginning of the new turns. Anything unreadable is kept as it is.
 */
function replaceableCopy(filePath: string, sourceId: string, next: Turn[]): { replace: boolean; encrypted: boolean } {
  const read = readJsonAtomicSyncReadOnly<StoredCopy>(filePath);
  if (read.status === 'missing') return { replace: true, encrypted: false };
  if (read.status !== 'ok') return { replace: false, encrypted: false };
  const stored = read.value;
  const encrypted = stored?.encrypted === true;
  try {
    if (stored?.metadata?.handoffSourceId !== sourceId || !Array.isArray(stored.messages)) {
      return { replace: false, encrypted };
    }
    const messages = (encrypted
      ? decryptSessionContent(stored.messages as Parameters<typeof decryptSessionContent>[0])
      : stored.messages) as Turn[];
    const untouched = turnsDigest(messages) === stored.metadata.handoffTurns;
    const prefix = messages.every((turn, index) => next[index] !== undefined && turnKey(turn) === turnKey(next[index]!));
    return { replace: untouched || prefix, encrypted };
  } catch {
    return { replace: false, encrypted };
  }
}

function isoTime(value: number | string | undefined, fallback: Date): string {
  const parsed = typeof value === 'number' ? new Date(value) : typeof value === 'string' ? new Date(value) : undefined;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : fallback.toISOString();
}

export function handoffSessionId(source: HandoffInput['source'], sourceId: string): string {
  const safe = sourceId.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  if (!safe) throw new Error('HANDOFF_INVALID_SOURCE_ID');
  return `${source}-${safe}`;
}

export function buildHandoffSession(input: HandoffInput, now = new Date()) {
  const engine = getDataRedactionEngine();
  let redactions = 0;
  const redact = (text: string): string => {
    const result = engine.redact(text);
    redactions += result.redactions.length;
    return result.redacted;
  };
  const messages = input.turns
    .filter((turn) => (turn.role === 'user' || turn.role === 'assistant') && typeof turn.text === 'string' && turn.text.trim())
    .map((turn) => ({
      type: turn.role as 'user' | 'assistant',
      content: redact(turn.text.slice(0, MAX_TURN_CHARS)),
      timestamp: isoTime(turn.timestamp, now),
    }));
  const createdAt = isoTime(input.createdAt, now);
  const session = {
    id: handoffSessionId(input.source, input.sourceId),
    name: redact(input.name || input.sourceId).slice(0, 200),
    workingDirectory: input.workingDirectory && path.isAbsolute(input.workingDirectory) ? input.workingDirectory : process.cwd(),
    model: input.model || 'unknown',
    messages,
    createdAt,
    lastAccessedAt: now.toISOString(),
    metadata: {
      handoffSource: input.source,
      handoffSourceId: input.sourceId,
      handoffAt: now.toISOString(),
      ...(input.profile ? { profile: input.profile } : {}),
    },
  };
  return { session, redactions };
}

export { cliSessionsDir };

export async function writeHandoffSession(input: HandoffInput, options: { dir?: string; now?: Date } = {}): Promise<HandoffResult> {
  const { session, redactions } = buildHandoffSession(input, options.now);
  if (session.messages.length === 0) throw new Error('HANDOFF_EMPTY_CONVERSATION');
  const dir = options.dir ?? cliSessionsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const baseId = session.id;
  const messageCount = session.messages.length;
  for (let copy = 1; copy <= MAX_COPIES; copy++) {
    const id = copy === 1 ? baseId : `${baseId}.${copy}`;
    const filePath = path.join(dir, `${id}.json`);
    // Compared and written under the lock the terminal session store takes.
    const written = await withSessionLock(filePath, async () => {
      const existing = replaceableCopy(filePath, input.sourceId, session.messages);
      if (!existing.replace) return false;
      const next = {
        ...session,
        id,
        metadata: { ...session.metadata, handoffTurns: turnsDigest(session.messages) },
      };
      // Same rule as SessionStore: a protected session is never rewritten in clear.
      const encrypt = process.env.SESSION_ENCRYPTION === 'true' || existing.encrypted;
      await writeJsonAtomic(
        filePath,
        encrypt ? { ...next, encrypted: true, messages: await encryptSessionContent(next.messages) } : next,
        { mode: 0o600 },
      );
      return true;
    });
    if (!written) continue;
    if (copy > 1) {
      logger.warn(`[handoff] ${baseId} has turns that this version does not: left untouched, new version written as ${id}`);
    }
    return {
      id,
      path: filePath,
      command: `buddy --resume ${id}`,
      messageCount,
      redactions,
      ...(copy > 1 ? { keptTerminalCopy: baseId } : {}),
    };
  }
  throw new Error('HANDOFF_TOO_MANY_COPIES');
}
