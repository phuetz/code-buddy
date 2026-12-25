import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { writeJsonAtomic } from '../utils/atomic-write.js';

const WINDOW_MS = 60_000;
const ECHO_TTL_MS = 300_000;
const MAX_RECORDS = 4096;
const tails = new Map<string, Promise<void>>();

/** A foreign/crash-left lock is never removed automatically: refuse closed. */
async function withRobotStateLock<T>(file: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(file);
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>((done) => { release = done; });
  tails.set(key, tail);
  await previous;
  try {
    const lock = await open(`${key}.lock`, 'wx', 0o600);
    try {
      return await task();
    } finally {
      try { await lock.close(); } finally { await unlink(`${key}.lock`); }
    }
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

/** Transport envelope, never extracted from the prompt or model response. */
export interface InboundRobotEvent {
  from: string;
  to: string;
  conversation: string;
  eventId: string;
  hop: number;
  issuedAt: number;
  body: string;
}

interface Reservation {
  pair: string;
  event: string;
  echo: string;
  at: number;
}

interface GuardState {
  version: 1;
  clock: number;
  reservations: Reservation[];
}

export type RobotGuardResult<T> = { accepted: true; value: T } | { accepted: false; reason: string };

function canonical(event: InboundRobotEvent): string {
  return JSON.stringify([1, event.from, event.to, event.conversation, event.eventId, event.hop, event.issuedAt, event.body]);
}

/** For trusted internal producers only. Signing keys must stay outside the LLM. */
export function signInboundRobotEvent(event: InboundRobotEvent, key: Uint8Array): InboundRobotEvent & { signature: string } {
  if (key.byteLength < 32) throw new Error('Robot signing key must contain at least 32 bytes');
  return { ...event, signature: createHmac('sha256', key).update(canonical(event)).digest('hex') };
}

function parseEvent(input: unknown): (InboundRobotEvent & { signature: string }) | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const value = input as Record<string, unknown>;
  for (const field of ['from', 'to', 'conversation', 'eventId'] as const) {
    if (typeof value[field] !== 'string' || !value[field].length || value[field].length > 256) return undefined;
  }
  if (typeof value.body !== 'string' || Buffer.byteLength(value.body) > 65_536) return undefined;
  if (!Number.isSafeInteger(value.hop) || Number(value.hop) < 1 || Number(value.hop) > 3) return undefined;
  if (!Number.isSafeInteger(value.issuedAt) || Number(value.issuedAt) < 0) return undefined;
  if (typeof value.signature !== 'string' || !/^[a-f0-9]{64}$/.test(value.signature)) return undefined;
  // Copy known primitive fields, so later caller mutation cannot change what was verified.
  return {
    from: value.from as string, to: value.to as string,
    conversation: value.conversation as string, eventId: value.eventId as string,
    hop: value.hop as number, issuedAt: value.issuedAt as number,
    body: value.body, signature: value.signature,
  };
}

function validState(input: unknown): input is GuardState {
  if (!input || typeof input !== 'object') return false;
  const state = input as GuardState;
  return state.version === 1 && Number.isSafeInteger(state.clock) && state.clock >= 0
    && Array.isArray(state.reservations) && state.reservations.length <= MAX_RECORDS
    && state.reservations.every((r) => r && ['pair', 'event', 'echo'].every((k) =>
      typeof r[k as keyof Reservation] === 'string' && /^[a-f0-9]{64}$/.test(String(r[k as keyof Reservation])))
      && Number.isSafeInteger(r.at) && r.at >= 0 && r.at <= state.clock);
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Authorized INTERNAL intake. Public bot adapters remain closed. Reservations
 * are committed before invoking the supplied agent callback, even if it fails.
 * The shared lock serializes independent instances/processes; corrupt state
 * and I/O failures refuse intake instead of silently granting a fresh budget.
 */
export class InboundRobotGuard {
  constructor(private readonly options: {
    ownId: string;
    trustedKeys: ReadonlyMap<string, Uint8Array>;
    statePath: string;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
  }) {}

  async dispatch<T>(input: unknown, invoke: (event: Readonly<InboundRobotEvent>) => Promise<T>): Promise<RobotGuardResult<T>> {
    if ((this.options.env ?? process.env).CODEBUDDY_INBOUND_AUTONOMY !== 'true') {
      return { accepted: false, reason: 'disabled' };
    }
    const event = parseEvent(input);
    if (!event) return { accepted: false, reason: 'invalid-envelope' };
    if (event.to !== this.options.ownId || event.from === this.options.ownId) return { accepted: false, reason: 'own-echo-or-destination' };
    const key = this.options.trustedKeys.get(event.from);
    if (!key || key.byteLength < 32) return { accepted: false, reason: 'unknown-robot' };
    const expected = createHmac('sha256', key).update(canonical(event)).digest();
    if (!timingSafeEqual(expected, Buffer.from(event.signature, 'hex'))) return { accepted: false, reason: 'unauthenticated' };
    const now = (this.options.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || now < event.issuedAt || now - event.issuedAt >= WINDOW_MS) return { accepted: false, reason: 'expired-or-future' };
    const pair = hash(JSON.stringify([[event.from, event.to].sort(), event.conversation]));
    const eventHash = hash(JSON.stringify([event.from, event.to, event.conversation, event.eventId]));
    const echo = hash(JSON.stringify([[event.from, event.to].sort(), event.conversation, event.body]));
    let refusal: string | undefined;
    try {
      await mkdir(dirname(this.options.statePath), { recursive: true, mode: 0o700 });
      refusal = await withRobotStateLock(this.options.statePath, async () => {
        let state: GuardState;
        try {
          const parsed: unknown = JSON.parse(await readFile(this.options.statePath, 'utf8'));
          if (!validState(parsed)) return 'invalid-state';
          state = parsed;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unreadable-state';
          state = { version: 1, clock: now, reservations: [] };
        }
        if (now < state.clock) return 'clock-regression';
        const recent = state.reservations.filter((r) => now - r.at < ECHO_TTL_MS);
        if (recent.some((r) => r.event === eventHash || r.echo === echo)) return 'echo';
        if (recent.filter((r) => r.pair === pair && now - r.at < WINDOW_MS).length >= 5) return 'budget';
        if (recent.length >= MAX_RECORDS) return 'capacity';
        recent.push({ pair, event: eventHash, echo, at: now });
        await writeJsonAtomic(this.options.statePath, { version: 1, clock: now, reservations: recent });
        return undefined;
      });
    } catch {
      return { accepted: false, reason: 'storage-unavailable' };
    }
    if (refusal) return { accepted: false, reason: refusal };
    return { accepted: true, value: await invoke(Object.freeze({
      from: event.from, to: event.to, conversation: event.conversation,
      eventId: event.eventId, hop: event.hop, issuedAt: event.issuedAt, body: event.body,
    })) };
  }
}
