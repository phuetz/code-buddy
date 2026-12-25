/** Append-only Alexa ingress. The receiver's file is opened read-only, never repaired. */
import { createHash } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { writeJsonAtomic } from '../utils/atomic-write.js';
import { logger, withPrivateLogContext } from '../utils/logger.js';

export interface AlexaMessage {
  requete: string;
  texte: string;
  source: 'alexa:lisa-maison';
}

interface InboxState {
  version: 1;
  offset: number;
  bootstrapUntil: number;
  file: string;
  read: string[];
  responses: number[];
}

export interface AlexaInboxOptions {
  inboxPath: string;
  statePath: string;
  respond: (message: AlexaMessage) => Promise<void>;
  maxPerMinute?: number;
  now?: () => number;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function isState(value: unknown): value is InboxState {
  const s = value as Partial<InboxState> | null;
  return Boolean(s && s.version === 1 && Number.isSafeInteger(s.offset) && s.offset! >= 0 &&
    Number.isSafeInteger(s.bootstrapUntil) && s.bootstrapUntil! >= 0 && typeof s.file === 'string' &&
    Array.isArray(s.read) && s.read.every(id => typeof id === 'string') &&
    Array.isArray(s.responses) && s.responses.every(t => Number.isFinite(t)));
}

/** A durable claim precedes side effects: at most one attempt, including after a crash.
 * A crash between claim and delivery can lose a reply; external sends cannot be atomic
 * with a local file. Failed deliveries are logged, never automatically replayed.
 * One consumer per state file (the resident Lisa server).
 */
export class AlexaInboxReader {
  private state?: InboxState;
  private scanOffset = 0;
  private partial = Buffer.alloc(0);
  private oversized = false;
  private running?: Promise<void>;
  private stopped = false;
  private readonly limit: number;

  constructor(private readonly options: AlexaInboxOptions) {
    if (resolve(options.inboxPath) === resolve(options.statePath)) {
      throw new Error('Alexa inbox and state must differ');
    }
    this.limit = Math.max(1, Math.min(60, Math.floor(options.maxPerMinute || 6)));
  }

  /** Concurrent polls share one pass; appends after its size snapshot wait for the next pass. */
  poll(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.scan().finally(() => { this.running = undefined; });
    return this.running;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.running;
  }

  private async save(next: InboxState): Promise<void> {
    await writeJsonAtomic(this.options.statePath, next);
    this.state = next;
  }

  private async scan(): Promise<void> {
    let handle;
    try {
      handle = await open(this.options.inboxPath, 'r');
    } catch (error) {
      if (!missing(error)) throw error;
      // Arm an empty baseline now: a file created later contains NEW messages.
      if (!this.state) await this.load('', 0);
      return;
    }
    try {
      const info = await handle.stat({ bigint: true });
      const size = Number(info.size);
      if (!Number.isSafeInteger(size)) {
        throw new Error('Alexa inbox size exceeds the safe offset range');
      }
      const file = `v2:${info.dev}:${info.ino}`;
      const legacyDev = Number(info.dev);
      const legacyIno = Number(info.ino);
      const legacyFile = `${legacyDev}:${legacyIno}`;
      const legacyIdentitySafe = Number.isSafeInteger(legacyDev) && Number.isSafeInteger(legacyIno);
      // Guard against a state path accidentally configured as a hard/symbolic link to the inbox.
      try {
        const stateInfo = await stat(this.options.statePath, { bigint: true });
        if (stateInfo.dev === info.dev && stateInfo.ino === info.ino) {
          throw new Error('Alexa inbox and state refer to the same file');
        }
      } catch (error) { if (!missing(error)) throw error; }
      if (!this.state) await this.load(file, size);
      if (this.state!.file === legacyFile) {
        if (!legacyIdentitySafe && (this.state!.offset > 0 || this.state!.bootstrapUntil > 0)) {
          throw new Error('Alexa ambiguous legacy file identity with progress; operator intervention required');
        }
        await this.save({ ...this.state!, file });
      }
      if (this.state!.file !== file || size < this.scanOffset) {
        await this.save({ ...this.state!, file, offset: 0, bootstrapUntil: 0 });
        this.scanOffset = 0;
        this.partial = Buffer.alloc(0);
        this.oversized = false;
      }
      const end = Math.min(size, this.scanOffset + 256 * 1024);
      while (!this.stopped && this.scanOffset < end) {
        const buffer = Buffer.alloc(Math.min(16 * 1024, end - this.scanOffset));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.scanOffset);
        if (!bytesRead) break;
        let start = 0;
        for (let i = 0; i < bytesRead; i++) {
          if (buffer[i] !== 10) continue;
          this.appendPartial(buffer.subarray(start, i));
          const nextOffset = this.scanOffset + i + 1;
          if (!await this.consume(nextOffset)) {
            this.scanOffset = this.state!.offset;
            this.partial = Buffer.alloc(0);
            this.oversized = false;
            return; // Rate budget exhausted: keep the message pending, without dropping it.
          }
          this.partial = Buffer.alloc(0);
          this.oversized = false;
          start = i + 1;
          if (this.stopped) break;
        }
        this.appendPartial(buffer.subarray(start, bytesRead));
        this.scanOffset += bytesRead;
      }
    } catch (error) {
      this.scanOffset = this.state?.offset ?? 0;
      this.partial = Buffer.alloc(0);
      this.oversized = false;
      throw error;
    } finally { await handle.close(); }
  }

  private appendPartial(bytes: Buffer): void {
    if (this.oversized) return;
    if (this.partial.length + bytes.length > 16 * 1024) {
      this.partial = Buffer.alloc(0);
      this.oversized = true;
    } else this.partial = Buffer.concat([this.partial, bytes]);
  }

  private async load(file: string, size: number): Promise<void> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.options.statePath, 'utf8'));
      if (!isState(parsed)) throw new Error('Invalid Alexa state');
      this.state = parsed;
    } catch (error) {
      if (!missing(error)) throw new Error('Alexa state unreadable; consumer stopped');
      await this.save({ version: 1, file, offset: 0, bootstrapUntil: size, read: [], responses: [] });
    }
    this.scanOffset = this.state!.offset;
  }

  private async consume(offset: number): Promise<boolean> {
    const state = this.state!;
    let message: Partial<AlexaMessage> | null = null;
    try { message = JSON.parse(this.partial.toString('utf8')) as Partial<AlexaMessage>; } catch { /* metadata only */ }
    const request = typeof message?.requete === 'string' ? message.requete : '';
    const id = createHash('sha256').update(request || String(offset)).digest('hex').slice(0, 16);
    const chars = typeof message?.texte === 'string' ? [...message.texte].length : 0;
    const valid = !this.oversized && request.length > 0 && request.length <= 512 &&
      message?.source === 'alexa:lisa-maison' && typeof message.texte === 'string' &&
      message.texte.trim().length > 0 && chars <= 500;
    const old = state.offset < state.bootstrapUntil;
    const duplicate = state.read.includes(request);
    const now = (this.options.now ?? Date.now)();
    const responses = state.responses.filter(t => t > now - 60_000);
    if (valid && !old && !duplicate && responses.length >= this.limit) return false;
    await this.save({
      ...state, offset,
      read: request && !duplicate ? [...state.read, request] : state.read,
      responses: valid && !old && !duplicate ? [...responses, now] : responses,
    });
    if (!valid || old || duplicate) {
      logger.info(`[alexa-inbox] ${!valid ? 'ignored' : old ? 'bootstrap' : 'duplicate'}`, { id, chars });
      return true;
    }
    try {
      await withPrivateLogContext({ id, chars }, () => this.options.respond(message as AlexaMessage));
      logger.info('[alexa-inbox] processed', { id, chars });
    } catch {
      logger.warn('[alexa-inbox] response failed; already claimed', { id, chars });
    }
    return true;
  }
}

export function alexaInboxEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEBUDDY_ALEXA_INBOX === 'true';
}

export async function startAlexaInbox(
  respond: AlexaInboxOptions['respond'],
  env: NodeJS.ProcessEnv = process.env,
): Promise<() => Promise<void>> {
  if (!alexaInboxEnabled(env)) return async () => {};
  const inboxPath = env.CODEBUDDY_ALEXA_INBOX_PATH || join(homedir(), '.local/share/lisa-entree-alexa/boite.jsonl');
  const reader = new AlexaInboxReader({
    inboxPath,
    statePath: env.CODEBUDDY_ALEXA_INBOX_STATE || `${inboxPath}.lisa-state.json`,
    maxPerMinute: Number(env.CODEBUDDY_ALEXA_INBOX_MAX_PER_MINUTE) || 6,
    respond,
  });
  const poll = async (): Promise<void> => {
    try { await reader.poll(); }
    catch { logger.warn('[alexa-inbox] read/state failure; no response sent'); }
  };
  await poll();
  const interval = Math.max(250, Number(env.CODEBUDDY_ALEXA_INBOX_POLL_MS) || 2000);
  const timer = setInterval(() => { void poll(); }, interval);
  timer.unref();
  return async () => { clearInterval(timer); await reader.stop(); };
}
