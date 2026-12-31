import { renderOutput } from '../conversation/output-presentation.js';
import { outputPresentationConfig } from '../config/output-presentation.js';
/**
 * Reminders — the robot reminds the user to do things (meds…), and the user flags them done.
 *
 * Persisted as JSON (companion-subsystem style, like sensory-rules.json) so it's portable and
 * hand-editable: `~/.codebuddy/reminders.json` (definitions) + `~/.codebuddy/companion/
 * reminder-log.jsonl` (fired/done/missed events). The store reuses the `Reminder` *shape* of
 * `src/memory/prospective-memory.ts` but NOT its SQLite engine.
 *
 * SAFETY is the point — this is health. A false "taken" → a missed or double dose, and ambient
 * speech gets mis-attributed ("c'est fait" about dinner must not mark the meds done). So an
 * acknowledgement is a candidate ONLY when (a) an explicit done-phrase is heard AND (b) a reminder
 * is pending in its ack window. The voice caller must also require an address and authenticated
 * owner confirmation before any mutation; timing alone cannot identify the speaker.
 *
 * @module companion/reminders
 */

import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdir, appendFile, stat, rename } from 'node:fs/promises';
import { logger } from '../utils/logger.js';
import { readJsonAtomic, writeJsonAtomic } from '../utils/atomic-write.js';
import { resolveUserName } from './user-name.js';
import { getCodeBuddyPath } from '../utils/codebuddy-home.js';

/** A reminder definition (shape mirrors prospective-memory's Reminder; stored as JSON). */
export interface Reminder {
  id: string;
  /** Short name, e.g. "médicaments". */
  label: string;
  /** Spoken/sent text; defaults to a phrase built from the label. */
  message?: string;
  /** Local time of day, 'HH:MM'. */
  time: string;
  /**
   * ONE-SHOT date, local 'YYYY-MM-DD'. When set, the reminder is due ONLY on that calendar day
   * (recurrence is off — `days` is ignored) and the runner retires it after it fires. This is what
   * a real one-time event ("j'ai un train demain") needs: without it every reminder is a forever
   * daily. Absent ⇒ the legacy recurring-time-of-day behaviour, unchanged.
   */
  date?: string;
  /** Days of week it applies (0=Sun … 6=Sat). Empty/undefined = every day. Ignored when `date` is set. */
  days?: number[];
  enabled: boolean;
  createdAt: string;
  /** ISO of the last time it fired — used to fire once per daily occurrence. */
  lastFiredAt?: string;
  /** ISO of the last acknowledgement. */
  lastDoneAt?: string;
}

export type ReminderLogEvent = 'fired' | 'done' | 'missed' | 'renag';

function remindersFile(): string {
  return process.env.CODEBUDDY_REMINDERS_FILE || getCodeBuddyPath('reminders.json');
}

/**
 * Companion stores (log / pending acks / snoozes) follow the reminders file
 * unless an explicit env override is set. Default layout is unchanged:
 * `~/.codebuddy/reminders.json` + `~/.codebuddy/companion/<name>`. A custom
 * `CODEBUDDY_REMINDERS_FILE` must not leak into the operator home.
 */
function companionStore(envKey: string, name: string): string {
  const override = process.env[envKey];
  if (override) return override;
  return join(dirname(remindersFile()), 'companion', name);
}

function logFile(): string {
  return companionStore('CODEBUDDY_REMINDER_LOG_FILE', 'reminder-log.jsonl');
}

// ── store ─────────────────────────────────────────────────────────────

export async function loadReminders(): Promise<Reminder[]> {
  const file = remindersFile();
  const parsed = await readJsonAtomic<unknown>(file, [], {
    mode: 0o600,
    isValid: (value): value is unknown => Boolean(
      Array.isArray(value)
      || (value && typeof value === 'object' && Array.isArray((value as { reminders?: unknown }).reminders)),
    ),
  });
  const record = parsed as { reminders?: unknown } | null;
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(record?.reminders)
      ? record.reminders
      : null;
  return (Array.isArray(list) ? list : []).filter(
    (r: unknown): r is Reminder => !!r && typeof (r as Reminder).id === 'string'
  );
}

export async function saveReminders(list: Reminder[]): Promise<void> {
  const file = remindersFile();
  await writeJsonAtomic(file, list, { mode: 0o600 });
}

/** 'HH:MM' validator. */
export function isValidTime(t: string): boolean {
  return /^([01]?\d|2[0-3]):[0-5]\d$/.test(t.trim());
}

/** Strict 'YYYY-MM-DD' validator (real calendar day). */
export function isValidDate(d: string): boolean {
  const s = d.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, day] = s.split('-').map(Number) as [number, number, number];
  if (m < 1 || m > 12 || day < 1 || day > 31) return false;
  const dt = new Date(y, m - 1, day);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === day;
}

/** Local 'YYYY-MM-DD' key for a moment (used to match a one-shot's date against "today"). */
function localDateKey(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** True when the reminder is a one-shot (dated) rather than a recurring time-of-day. */
export function isOneShot(r: Reminder): boolean {
  return typeof r.date === 'string' && r.date.length > 0;
}

export interface AddReminderInput {
  label: string;
  time: string;
  /** One-shot local date 'YYYY-MM-DD' — makes this a single dated reminder, not a daily recurring. */
  date?: string;
  days?: number[];
  message?: string;
  now?: Date;
}

export async function addReminder(input: AddReminderInput): Promise<Reminder> {
  if (!input.label?.trim()) throw new Error('reminder needs a label');
  if (!isValidTime(input.time)) throw new Error(`invalid time '${input.time}' (expected HH:MM)`);
  if (input.date && !isValidDate(input.date))
    throw new Error(`invalid date '${input.date}' (expected YYYY-MM-DD)`);
  const now = input.now ?? new Date();
  const reminder: Reminder = {
    id: `r-${now.getTime().toString(36)}-${Math.floor((now.getTime() % 1000) + 1).toString(36)}`,
    label: input.label.trim(),
    ...(input.message ? { message: input.message.trim() } : {}),
    time: input.time.trim(),
    // A dated one-shot ignores the weekly `days` mask (they're contradictory).
    ...(input.date
      ? { date: input.date.trim() }
      : input.days && input.days.length
        ? { days: input.days }
        : {}),
    enabled: true,
    createdAt: now.toISOString(),
  };
  const list = await loadReminders();
  // Anti-duplicate: saying the same thing twice must not stack identical reminders. An enabled
  // reminder with the same normalized label + time + cadence (date/days) is returned as-is.
  const dupe = list.find((r) => r.enabled && reminderKey(r) === reminderKey(reminder));
  if (dupe) {
    logger.info(`[reminders] duplicate ignored: "${reminder.label}" at ${reminder.time}`);
    return dupe;
  }
  list.push(reminder);
  await saveReminders(list);
  return reminder;
}

/** Identity key for de-duplication: normalized label + time + one-shot date + weekday mask. */
function reminderKey(r: Pick<Reminder, 'label' | 'time' | 'date' | 'days'>): string {
  const label = normLabel(r.label).replace(/^prendre (?:(?:mes|les|mon|ma|le|la) )?/u, '');
  return `${label}|${r.time}|${r.date ?? ''}|${(r.days ?? [])
    .slice()
    .sort((a, b) => a - b)
    .join(',')}`;
}

export async function removeReminder(id: string): Promise<boolean> {
  const list = await loadReminders();
  const next = list.filter((r) => r.id !== id);
  if (next.length === list.length) return false;
  await saveReminders(next);
  return true;
}

export async function listReminders(): Promise<Reminder[]> {
  return loadReminders();
}

// ── due detection ─────────────────────────────────────────────────────

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** Is the reminder due now (time reached today, right day, not already fired this occurrence)? */
export function isDue(r: Reminder, now: Date): boolean {
  if (!r.enabled) return false;
  if (isOneShot(r)) {
    // A one-shot is due ONLY on its calendar date. A past date never fires (and the runner will
    // have retired it); this is what stops a one-time event from recurring every day.
    if (!isValidDate(r.date!) || localDateKey(now) !== r.date) return false;
  } else if (r.days && r.days.length > 0 && !r.days.includes(now.getDay())) {
    return false;
  }
  const [h, m] = r.time.split(':').map(Number);
  if (h === undefined || m === undefined) return false;
  const occ = new Date(now);
  occ.setHours(h, m, 0, 0);
  if (now < occ) return false; // not yet time today
  if (isOneShot(r) && r.lastFiredAt) return false; // a dated occurrence is consumed permanently
  if (r.lastFiredAt) {
    const lf = new Date(r.lastFiredAt);
    if (sameDay(lf, occ) && lf >= occ) return false; // already fired this occurrence
  }
  return true;
}

export async function dueReminders(now: Date): Promise<Reminder[]> {
  return (await loadReminders()).filter((r) => isDue(r, now));
}

// ── persistence of state transitions ──────────────────────────────────

export async function logReminderEvent(
  event: ReminderLogEvent,
  reminder: Pick<Reminder, 'id' | 'label'>,
  extra: Record<string, unknown> = {},
  now: Date = new Date()
): Promise<void> {
  try {
    const file = logFile();
    await mkdir(join(file, '..'), { recursive: true });
    try {
      const info = await stat(file);
      if (info.size > 1024 * 1024) await rename(file, `${file}.1`);
    } catch {
      /* no file yet */
    }
    await appendFile(
      file,
      `${JSON.stringify({ ts: now.toISOString(), event, id: reminder.id, label: reminder.label, ...extra })}\n`,
      'utf8'
    );
  } catch (err) {
    logger.warn(
      `[reminders] could not log ${event}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function patchReminder(id: string, patch: Partial<Reminder>): Promise<Reminder | null> {
  const list = await loadReminders();
  const idx = list.findIndex((r) => r.id === id);
  if (idx < 0) return null;
  list[idx] = { ...list[idx]!, ...patch };
  await saveReminders(list);
  return list[idx]!;
}

export async function markFired(id: string, now: Date = new Date()): Promise<Reminder | null> {
  const r = await patchReminder(id, { lastFiredAt: now.toISOString() });
  if (r) await logReminderEvent('fired', r, {}, now);
  return r;
}

/** Enable/disable a reminder (admin). Returns the updated reminder, or null if not found. */
export async function setReminderEnabled(id: string, enabled: boolean): Promise<Reminder | null> {
  return patchReminder(id, { enabled });
}

export async function markDone(
  id: string,
  via: 'voice' | 'telegram' | 'cli',
  now: Date = new Date()
): Promise<Reminder | null> {
  // For a RECURRING reminder, "done" acks only today's occurrence (a meds reminder must return
  // tomorrow — health safety). For a ONE-SHOT, "done" retires it for good (else "c'est fait" would
  // leave a dead dated reminder enabled). We read the pre-state to decide, then write once.
  const list = await loadReminders();
  const idx = list.findIndex((r) => r.id === id);
  if (idx < 0) {
    closeAck(id);
    return null;
  }
  const retire = isOneShot(list[idx]!);
  list[idx] = {
    ...list[idx]!,
    lastDoneAt: now.toISOString(),
    ...(retire ? { enabled: false } : {}),
  };
  await saveReminders(list);
  await logReminderEvent('done', list[idx]!, { via, ...(retire ? { retired: true } : {}) }, now);
  closeAck(id);
  return list[idx]!;
}

// ── pending-ack registry (in-memory) ──────────────────────────────────
// Shared between the runner (which opens acks when a reminder fires) and the speech path
// (which matches "c'est fait"). A bare singleton: the daemon is one process.

interface PendingAck {
  id: string;
  label: string;
  firedAt: number;
  nags: number;
}
const pending = new Map<string, PendingAck>();

export function ackWindowMs(): number {
  const n = Number(process.env.CODEBUDDY_REMINDER_ACK_WINDOW_MS);
  return Number.isFinite(n) && n > 0 ? n : 300_000; // 5 min
}

export function openAck(reminder: Pick<Reminder, 'id' | 'label'>, nowMs: number): void {
  pending.set(reminder.id, { id: reminder.id, label: reminder.label, firedAt: nowMs, nags: 0 });
  void savePendingAcks();
}
export function closeAck(id: string): void {
  if (pending.delete(id)) void savePendingAcks();
}
export function bumpNag(id: string): number {
  const a = pending.get(id);
  if (!a) return 0;
  a.nags += 1;
  void savePendingAcks();
  return a.nags;
}
/** Pending acks still inside the window, newest first. */
export function pendingAcks(nowMs: number, windowMs = ackWindowMs()): PendingAck[] {
  return [...pending.values()]
    .filter((a) => nowMs - a.firedAt < windowMs)
    .sort((x, y) => y.firedAt - x.firedAt);
}
/** Expire (return + drop) acks whose window elapsed — the "missed" candidates. */
export function expireAcks(nowMs: number, windowMs = ackWindowMs()): PendingAck[] {
  const expired = [...pending.values()].filter((a) => nowMs - a.firedAt >= windowMs);
  for (const a of expired) pending.delete(a.id);
  if (expired.length) void savePendingAcks();
  return expired;
}
/** Test seam. */
export function resetAcks(): void {
  pending.clear();
}

// ── pending-ack PERSISTENCE (survive a restart mid-window — health safety) ──
// Without this, a `buddy server` restart between a reminder firing and the ack silently loses
// the pending ack: no re-nag, and — worse — NO `missed` log. The registry is mirrored to disk on
// every mutation and reloaded at runner start, so a fired-but-unacked dose still escalates.

function pendingAcksFile(): string {
  return companionStore('CODEBUDDY_REMINDER_PENDING_FILE', 'pending-acks.json');
}

/**
 * Fire-and-forget disk mirrors (`void savePendingAcks()` / `void saveSnoozes()`)
 * still in flight. `whenRemindersPersisted()` lets a caller that is about to
 * remove the store directory (tests, a tear-down) wait for them first — on
 * Windows an unfinished write leaves the directory ENOTEMPTY.
 */
const pendingWrites = new Set<Promise<unknown>>();
function trackWrite(write: Promise<unknown>): Promise<void> {
  pendingWrites.add(write);
  void write.finally(() => pendingWrites.delete(write));
  return write.then(() => undefined);
}
export async function whenRemindersPersisted(): Promise<void> {
  while (pendingWrites.size > 0) {
    await Promise.allSettled([...pendingWrites]);
  }
}

function savePendingAcks(): Promise<void> {
  return trackWrite(savePendingAcksNow());
}
async function savePendingAcksNow(): Promise<void> {
  try {
    const file = pendingAcksFile();
    await mkdir(join(file, '..'), { recursive: true });
    await writeJsonAtomic(file, [...pending.values()], { mode: 0o600 });
  } catch (err) {
    logger.warn(
      `[reminders] could not persist pending acks: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** Restore the pending-ack registry from disk (call at runner start). ENOENT = empty; anything else throws. */
export async function loadPendingAcks(): Promise<void> {
  const file = pendingAcksFile();
  const parsed = await readJsonAtomic<unknown[]>(file, [], {
    mode: 0o600,
    isValid: (value): value is unknown[] => Array.isArray(value),
  });
  const loaded = new Map<string, PendingAck>();
  for (const a of parsed) {
    if (a && typeof (a as PendingAck).id === 'string' && Number.isFinite((a as PendingAck).firedAt)) {
      const ack = a as PendingAck;
      loaded.set(ack.id, {
        id: ack.id,
        label: typeof ack.label === 'string' ? ack.label : ack.id,
        firedAt: ack.firedAt,
        nags: Number.isFinite(ack.nags) ? ack.nags : 0,
      });
    }
  }
  pending.clear();
  for (const [id, ack] of loaded) pending.set(id, ack);
}

// ── the safety-critical matcher ───────────────────────────────────────

// CLOSED GRAMMAR. The whole utterance must read
//   [short introduction]* <acknowledgement> [courtesy | emoji | punctuation]*
// and every part comes from a fixed list. Any other word (negation, "mais", "ou pas", "non",
// "enfin", "pas encore", "hier", "ce matin", "tu crois", "je crois"…) leaves the reminder
// pending: a false negative only repeats the reminder, a false positive skips a dose.
// Matching runs on lowercase text without diacritics (STT often drops accents), with the
// apostrophe variants unified. STT may also write "j ai" or "jai" for "j'ai".
const ACK_SEPARATOR = '[\\s.,!…:;]';
const APOS = "(?:'|\\s)?";
// Medication nouns confirming an intentional dose. NOTE: no bare articles here.
const MED_NOUN =
  '(?:(?:le|la|les|mes|mon|ma|du|de la) )?(?:medicaments?|comprimes?|cachets?|pilules?|traitement|gouttes?)';
// A dose name, not a time: "mes gouttes du soir". "ce matin" or "hier" stay unbound because they
// may name another dose than the pending one.
const DOSE_PERIODS = ['matin', 'midi', 'soir'] as const;
type DosePeriod = (typeof DOSE_PERIODS)[number];
const DOSE = `(?: (?:du|de) (?:${DOSE_PERIODS.join('|')}))?`;
// Local hours each spoken period may name; the overlaps and the 15:00-17:00 gap stay strict.
function firedDuring(firedAt: number, period: DosePeriod): boolean {
  const hour = new Date(firedAt).getHours();
  if (period === 'matin') return hour >= 4 && hour < 12;
  if (period === 'midi') return hour >= 11 && hour < 15;
  return hour >= 17 || hour < 4;
}
const COURTESY =
  '(?:merci(?: beaucoup| bien)?|cherie?|ma cherie|mon cheri|mon c(?:œ|oe)ur|mon amour|ma belle|ma puce|ma grande|'
  + 'petite s(?:œ|oe)ur|s(?:œ|oe)urette|lisa|ok|okay|voila|bisous?)';
// Only approving or affectionate emoji. An open class would accept ❌ 👎 🤔 🤷 🙅 🚫 as a yes.
const ACK_EMOJI = '[👍👌✅✔☑💚💙💜🧡💛❤💕💖💗😘🥰😍🙏😊🙂☺😀😄😁💪🎉👏🤗😉]\\uFE0F?\\p{Emoji_Modifier}?';
// Separators are disjoint from courtesy words and emoji. Words need a separator; emoji can touch.
const ACK_END = `(?:${ACK_SEPARATOR}+${COURTESY}|${ACK_SEPARATOR}*${ACK_EMOJI})*${ACK_SEPARATOR}*$`;
// An acknowledgement must be the main clause. Only these short introductions can precede it.
// "ah" and "bon" stay out: "ah bon je les ai pris" is disbelief, "bon c'est pris" a seat taken.
const ACK_PREFIX = `(?:(?:oui|ouais|ah oui|ah ouais|yes|c${APOS}est bon|${COURTESY})${ACK_SEPARATOR}+)*`;
const TOOK = '(?:(?:bien|deja) )?pris';
const TOOK_THEM = '(?:(?:bien|deja|tous|toutes) ){0,2}pris(?:es?)?';
const DONE_PHRASE = new RegExp(
  `^${ACK_PREFIX}(?:` + [
    `(?:c${APOS}est (?:fait|pris)|done|taken)${ACK_END}`,
    // A named acknowledgement binds only to a pending reminder whose label is the whole rest.
    `c${APOS}est fait pour (?<namedRest>\\S.*)$`,
    // A bare "le" must be terminal so "j'ai pris le train" does not match.
    `j${APOS}ai ${TOOK}(?: (?:le|la|les|ca)| ${MED_NOUN}${DOSE})?${ACK_END}`,
    `(?:je l${APOS}|je les |j${APOS}les )ai ${TOOK_THEM}${ACK_END}`,
    `je viens (?:juste )?de (?:(?:les |le |la |l${APOS})prendre|prendre ${MED_NOUN}${DOSE})${ACK_END}`,
  ].join('|') + ')',
  'u'
);

function normAck(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[’‘ʼ`´]/g, "'")
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/\s+/g, ' ');
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** "c'est fait pour <rest>": the rest must be [determiner] + the label + courtesy, nothing else. */
function namesLabel(rest: string, label: string): boolean {
  const base = normAck(label).replace(/[.,!…:;]+$/u, '');
  const variants = new Set([base, base.replace(/^prendre (?:(?:mes|les|mon|ma|le|la|du) )?/u, '')]);
  return [...variants].some((variant) => variant.length > 0 && new RegExp(
    `^(?:(?:le|la|les|un|une|des|mes|mon|ma|du|de la) |l')?${escapeRegExp(variant)}${ACK_END}`,
    'u',
  ).test(rest));
}

/**
 * Does this transcript acknowledge a pending reminder? Returns the reminder id to mark done, or
 * null. PURE (no mutation): binds ONLY when the whole utterance is an acknowledgement of the
 * closed grammar above AND a reminder is pending in its window. An explicitly mentioned label
 * wins; otherwise multiple pending reminders retain the most-recently-fired fallback and the
 * caller reads the bind back.
 */
export function matchAck(text: string, nowMs: number, windowMs = ackWindowMs()): string | null {
  if (!text || /[?？⁇⁈⁉❓❔]|\best[-\s]+ce\s+que\b/iu.test(text)) return null;
  const normalized = normAck(text);
  const phrase = DONE_PHRASE.exec(normalized);
  if (!phrase) return null;
  const namedRest = phrase.groups?.namedRest;
  // A dose period ("du soir") must not bind a reminder labelled for another period. A label
  // without a period binds only when it fired during the spoken one: "du matin" said after the
  // 20:00 reminder names the morning dose, not the evening one.
  const period = normalized.match(/ d[eu] (matin|midi|soir)\b/u)?.[1] as DosePeriod | undefined;
  const candidates = pendingAcks(nowMs, windowMs).filter((candidate) => {
    if (!period) return true;
    const labelWords = normLabel(candidate.label).split(' ');
    if (DOSE_PERIODS.some((other) => other !== period && labelWords.includes(other))) return false;
    return labelWords.includes(period) || firedDuring(candidate.firedAt, period);
  });
  if (namedRest !== undefined) {
    return candidates.find((candidate) => namesLabel(namedRest, candidate.label))?.id ?? null;
  }
  const words = normLabel(text).split(' ').filter(Boolean);
  const mentionsLabel = (label: string): boolean => {
    const labelWords = normLabel(label).split(' ').filter(Boolean);
    if (labelWords.length === 0 || labelWords.length > words.length) return false;
    return words.some((_, start) =>
      start + labelWords.length <= words.length &&
      labelWords.every((word, offset) => words[start + offset] === word),
    );
  };
  const explicitlyNamed = candidates.find((candidate) => mentionsLabel(candidate.label));
  if (explicitlyNamed) return explicitlyNamed.id;
  return candidates[0]?.id ?? null;
}

/** Spoken confirmation read back after a bind, so a mis-bind is audible + correctable. */
export function reminderReadback(label: string): string {
  return `Ok, je note que c'est fait : ${label}.`;
}

/** The spoken/sent reminder text. */
export function reminderMessage(r: Reminder): string {
  return r.message?.trim() || `${resolveUserName()}, c'est l'heure : ${r.label}.`;
}

const CREATE_VERB = /\b(rappelle[- ]?moi|rappelle moi|pense à me rappeler|note de)\b/i;

const FR_WEEKDAYS: Record<string, number> = {
  dimanche: 0,
  lundi: 1,
  mardi: 2,
  mercredi: 3,
  jeudi: 4,
  vendredi: 5,
  samedi: 6,
};

/** Lowercase + strip diacritics (STT drops accents). */
function normFr(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}+/gu, '');
}

/**
 * Resolve a French RELATIVE date phrase to a local 'YYYY-MM-DD', or null if none is present.
 * Handles "aujourd'hui/ce soir/ce matin", "demain", "après-demain", a weekday name (next
 * occurrence), and "le N" (day-of-month, this month or next). Deterministic + pure (takes `now`).
 * Deliberately NARROW: only a clear future-date cue makes a reminder one-shot; anything else stays
 * a recurring time-of-day (so "rappelle-moi mes médicaments à 9h" is unchanged).
 */
export function parseRelativeFrenchDate(text: string, now: Date = new Date()): string | null {
  const t = normFr(text);
  const at = (base: Date, addDays: number): string => {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + addDays);
    return localDateKey(d);
  };
  if (/\bapres[- ]?demain\b/.test(t)) return at(now, 2);
  if (/\bdemain\b/.test(t)) return at(now, 1);
  if (/\b(aujourd'?hui|ce soir|ce matin|cet apres[- ]?midi|ce midi|tout a l'heure)\b/.test(t))
    return at(now, 0);
  // "dans N jours" / "la semaine prochaine".
  const inDays = t.match(/\bdans\s+(\d+)\s+jours?\b/);
  if (inDays) {
    const n = parseInt(inDays[1]!, 10);
    if (n > 0 && n <= 365) return at(now, n);
  }
  if (/\b(la semaine prochaine|dans une semaine)\b/.test(t)) return at(now, 7);
  for (const [name, dow] of Object.entries(FR_WEEKDAYS)) {
    if (new RegExp(`\\b${name}\\b`).test(t)) {
      let ahead = (dow - now.getDay() + 7) % 7;
      if (ahead === 0) ahead = 7; // "jeudi" said on a Thursday → next Thursday
      return at(now, ahead);
    }
  }
  const dom = t.match(/\ble\s+(\d{1,2})\b/);
  if (dom) {
    const day = parseInt(dom[1]!, 10);
    if (day >= 1 && day <= 31) {
      // This month if the day is still ahead, else next month.
      let month = now.getMonth();
      let year = now.getFullYear();
      if (day <= now.getDate()) {
        month += 1;
        if (month > 11) {
          month = 0;
          year += 1;
        }
      }
      const d = new Date(year, month, day);
      if (d.getDate() === day) return localDateKey(d);
    }
  }
  return null;
}

/** French STT hours, kept separate from authorization (the room microphone still needs confirmation). */
function spokenReminderTime(text: string): { matched: string; hour: number; minute: number } | null {
  const names = ['zéro', 'une', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf',
    'dix', 'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize', 'dix-sept', 'dix-huit',
    'dix-neuf', 'vingt', 'vingt et une', 'vingt-deux', 'vingt-trois'];
  const hours = names.slice().reverse().map((name) => name.replace(/[- ]/g, '[- ]'));
  const pattern = new RegExp('(?:^|\\s)(?:à|a)\\s*(' + hours.join('|') +
    '|un|zero|vingt[- ]et[- ]un|\\d{1,2})\\s*(?:heures?\\b|h(?![a-z])|:)' +
    '(?:\\s*(\\d{1,2}))?(?:\\s+(du soir|de l[’\']après-midi|du matin))?', 'iu');
  const match = text.match(pattern) ?? text.match(/\b(\d{1,2}):(\d{2})\b/);
  if (!match) return null;
  const afterTime = text.slice((match.index ?? 0) + match[0].length);
  // Unsupported spoken minutes must be clarified, never silently rounded down to the hour.
  if (/^\s*(?:\d|(?:cinq|dix|quinze|vingt|trente|quarante|cinquante|et|moins)\b)/iu.test(afterTime)) return null;
  const word = normFr(match[1]!).replace(/-/g, ' ');
  let hour = /^\d+$/.test(word) ? Number(word)
    : word === 'un' ? 1 : word === 'vingt et un' ? 21
      : names.findIndex((name) => normFr(name).replace(/-/g, ' ') === word);
  const minute = Number(match[2] ?? 0);
  if (hour < 0 || hour > 23 || minute > 59) return null;
  if (match[3]) {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (/matin/i.test(match[3]) ? 0 : 12);
  }
  return { matched: match[0], hour, minute };
}

/**
 * Parse a spoken reminder-creation request ("rappelle-moi mes médicaments à 9h") into an
 * AddReminderInput, or null if it isn't one. Pure + deterministic (unit-testable without a mic).
 * Intentionally simple: needs a creation verb AND a parseable time. A relative-date cue ("demain",
 * "jeudi") makes it a ONE-SHOT (`date` set); otherwise it stays a recurring time-of-day.
 */
export function parseVoiceReminder(text: string, now: Date = new Date()): AddReminderInput | null {
  const source = (text ?? '').trim();
  // A later explicit request wins over wake words and unrelated STT noise before it.
  const verb = [...source.matchAll(new RegExp(CREATE_VERB.source, 'gi'))].at(-1);
  if (!verb || verb.index === undefined) return null;
  const t = source.slice(verb.index);
  const tm = spokenReminderTime(t);
  if (!tm) return null;
  const hh = tm.hour;
  const mm = tm.minute;
  // Lead time — "rappelle-moi 30 min AVANT mon train à 10h38" fires at 10h08 (event − lead), with a
  // label that says how far ahead. Only same-day (a lead crossing midnight keeps the event time).
  let fireH = hh;
  let fireM = mm;
  let leadLabel = '';
  const leadM = t.match(/(\d+)\s*(min|minute|minutes|h|heure|heures)\s+avant/i);
  if (leadM) {
    const nLead = parseInt(leadM[1]!, 10);
    const isHour = /^h/i.test(leadM[2]!);
    const total = hh * 60 + mm - (isHour ? nLead * 60 : nLead);
    if (total >= 0) {
      fireH = Math.floor(total / 60);
      fireM = total % 60;
      leadLabel = ` (dans ${nLead} ${isHour ? `heure${nLead > 1 ? 's' : ''}` : `minute${nLead > 1 ? 's' : ''}`})`;
    }
  }
  const time = `${String(fireH).padStart(2, '0')}:${String(fireM).padStart(2, '0')}`;
  const daily = /\b(?:tous les (?:jours|soirs?)|chaque (?:jour|soir))\b/iu;
  const weekday = `(?:${Object.keys(FR_WEEKDAYS).join('|')})s?`;
  const weekly = new RegExp(`\\b(?:tous les|chaque|les)\\s+(${weekday}(?:(?:\\s*,\\s*|\\s+et\\s+)(?:les\\s+)?${weekday})*)\\b`, 'iu');
  const week = t.match(weekly);
  const days = week ? [...new Set([...week[1]!.matchAll(new RegExp(weekday, 'gi'))]
    .map((match) => FR_WEEKDAYS[match[0].toLowerCase().replace(/s$/, '')]!))] : undefined;
  const datedText = t.replace(tm.matched, ' ').replace(daily, ' ').replace(weekly, ' ');
  // Unsupported or conflicting recurrence must not silently become daily (or lose weekdays).
  if (/\b(?:tous les|toutes les|chaque)\b/iu.test(datedText) || (days && daily.test(t))) return null;
  const date = parseRelativeFrenchDate(datedText, now);
  if (days && date) return null;
  const label =
    (t
      .replace(CREATE_VERB, ' ')
      .replace(/\b\d+\s*(?:min|minute|minutes|h|heure|heures)\s+avant\b/gi, ' ') // strip the lead phrase
      .replace(tm.matched, ' ')
      .replace(daily, ' ')
      .replace(weekly, ' ')
      .replace(/\b\d{1,2}:\d{2}\b/, ' ')
      // Strip the date cue too, so the label is "train", not "train demain".
      .replace(
        /\b(apr[èe]s[- ]?demain|demain|aujourd'?hui|ce soir|ce matin|cet apr[èe]s[- ]?midi|ce midi|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b/gi,
        ' '
      )
      .replace(/\bdans\s+\d+\s+jours?\b/gi, ' ')
      .replace(/\b(la semaine prochaine|dans une semaine)\b/gi, ' ')
      .replace(/\ble\s+\d{1,2}\b/gi, ' ')
      .replace(/\b(de|d'|tous les jours|chaque jour|stp|s'il te pla[iî]t|mon|ma|mes)\b/gi, ' ')
      .replace(/[.,!?]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'rappel') + leadLabel;
  return { label, time, ...(date ? { date } : {}), ...(days ? { days } : {}) };
}

// ── voice MANAGEMENT of reminders (list / remove / disable) ────────────
// So the user can say "supprime le rappel du train" instead of needing the CLI. The parse + fuzzy
// match + spoken-summary logic is pure/testable; `handleReminderVoiceCommand` wires it to the store.

/** Lowercase, strip diacritics + punctuation → clean word sequence (STT-friendly). */
function normLabel(s: string): string {
  return (s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const REMINDER_LIST_RE =
  /\b(mes rappels|quels rappels|quels sont mes rappels|liste (les|mes) rappels|montre.{0,12}rappels|c est quoi mes rappels|combien de rappels)\b/;
const REMINDER_REMOVE_RE = /\b(oublie|annule|supprime|enleve|efface|retire)\b/;
const REMINDER_DISABLE_RE = /\b(desactive|coupe|suspends?|arrete)\b/;

export type ReminderCommand =
  | { kind: 'list' }
  | { kind: 'agenda'; days: number }
  | { kind: 'remove'; target: string }
  | { kind: 'disable'; target: string };

const REMINDER_AGENDA_RE =
  /\b(mon agenda|mon planning|qu est ce que j ai|qu ai je|quoi de prevu|ce qui est prevu|mes rendez vous|a venir|prochains rappels|prochains jours)\b/;

/** The label fragment after the word "rappel", stripped of stopwords ("du train" → "train"). */
function targetAfterRappel(t: string): string {
  const idx = t.indexOf('rappel');
  let rest = idx >= 0 ? t.slice(idx + 'rappel'.length) : t;
  rest = rest.replace(/^s\b/, ' '); // "rappels"
  return rest
    .replace(/\b(du|de|des|la|le|les|mon|ma|mes|pour|d|a|au|aux|ce|cet|cette)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse a spoken reminder-MANAGEMENT command (list / remove / disable), or null. Deliberately does
 * NOT fire on a creation ("rappelle-moi …") or a bare verb without "rappel". Pure + testable.
 */
export function parseReminderCommand(text: string): ReminderCommand | null {
  const t = normLabel(text);
  if (!t) return null;
  const isRemove = REMINDER_REMOVE_RE.test(t);
  const isDisable = REMINDER_DISABLE_RE.test(t);
  // Agenda ("qu'est-ce que j'ai demain / cette semaine") — a calendar view by date.
  if (REMINDER_AGENDA_RE.test(t) && !isRemove && !isDisable && !CREATE_VERB.test(text)) {
    let days = 7;
    if (/\baujourd hui\b/.test(t)) days = 0;
    else if (/\bdemain\b/.test(t)) days = 1;
    return { kind: 'agenda', days };
  }
  // A pure query ("quels sont mes rappels") — but not when a remove/disable/create verb is present.
  if (REMINDER_LIST_RE.test(t) && !isRemove && !isDisable && !CREATE_VERB.test(text)) {
    return { kind: 'list' };
  }
  if (!/\brappel\b/.test(t)) return null; // remove/disable must target "le rappel …"
  if (isDisable) return { kind: 'disable', target: targetAfterRappel(t) };
  if (isRemove) return { kind: 'remove', target: targetAfterRappel(t) };
  return null;
}

/** True when the utterance is a reminder-management command (for the voice shortcut gate). */
export function isReminderVoiceCommand(text: string): boolean {
  return parseReminderCommand(text) !== null;
}

/** Find the reminder that best matches a spoken label fragment (token overlap + substring), or null. */
export function matchReminderByLabel(reminders: Reminder[], target: string): Reminder | null {
  const t = normLabel(target);
  if (!t) return null;
  const tTokens = new Set(t.split(' ').filter(Boolean));
  let best: Reminder | null = null;
  let bestScore = 0;
  for (const r of reminders) {
    const rl = normLabel(r.label);
    let overlap = 0;
    for (const tok of rl.split(' ')) if (tTokens.has(tok)) overlap++;
    const contains = rl.includes(t) || t.includes(rl) ? 2 : 0;
    const score = overlap + contains;
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }
  return bestScore > 0 ? best : null;
}

/**
 * A spoken cadence phrase for a reminder — "demain" / "aujourd'hui" / "le YYYY-MM-DD" for a one-shot,
 * "chaque lundi, mercredi" for a weekday mask, else "tous les jours". So the confirmation reads back
 * the RECURRENCE (a mis-captured "tous les jours" is now audible — the train-bug class of confusion).
 */
export function reminderCadencePhrase(
  r: Pick<Reminder, 'date' | 'days'>,
  now: Date = new Date()
): string {
  if (r.date) {
    const today = localDateKey(now);
    const tomorrow = localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
    if (r.date === today) return "aujourd'hui";
    if (r.date === tomorrow) return 'demain';
    return `le ${r.date}`;
  }
  if (r.days?.length) {
    const names = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
    return `chaque ${r.days
      .map((d) => names[d])
      .filter(Boolean)
      .join(', ')}`;
  }
  return 'tous les jours';
}

// ── AGENDA (a calendar view of upcoming reminder occurrences) ─────────

const FR_DAY_NAMES = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];

export interface AgendaEntry {
  id: string;
  label: string;
  /** Epoch ms of the occurrence (local). */
  at: number;
  time: string;
  recurring: boolean;
}

/** Local epoch ms for Y / month0 / day at HH:MM, or null if the time is malformed. */
function occurrenceAt(year: number, month0: number, day: number, time: string): number | null {
  const [h, m] = time.split(':').map(Number);
  if (h === undefined || m === undefined) return null;
  return new Date(year, month0, day, h, m, 0, 0).getTime();
}

/**
 * Upcoming reminder occurrences over the next `days` days, chronological. A one-shot dated reminder
 * appears once (on its day); a recurring reminder appears once per applicable day in the window
 * (respecting its weekday mask). Past occurrences and disabled reminders are skipped. Pure + testable.
 */
export function agendaFor(reminders: Reminder[], nowMs: number, days: number): AgendaEntry[] {
  const span = Math.max(0, Math.floor(days));
  const base = new Date(nowMs);
  // Window in CALENDAR days: from now through the END of the day `span` days ahead (so "demain" covers
  // ALL of tomorrow, not just now+24h). End-exclusive at the start of the day AFTER the last one.
  const windowEnd = new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + span + 1,
    0,
    0,
    0,
    0
  ).getTime();
  if (!Number.isFinite(windowEnd)) return [];
  const agendaLimit = 30;
  const out: AgendaEntry[] = [];
  for (const r of reminders) {
    if (!r.enabled || !isValidTime(r.time)) continue;
    if (isOneShot(r)) {
      if (!isValidDate(r.date!)) continue;
      const [y, mo, d] = r.date!.split('-').map(Number) as [number, number, number];
      const at = occurrenceAt(y, mo - 1, d, r.time);
      if (at != null && at >= nowMs && at < windowEnd) {
        out.push({ id: r.id, label: r.label, at, time: r.time, recurring: false });
      }
    } else {
      // This reminder's later occurrences cannot enter the first page.
      const limit = out.length + agendaLimit;
      for (let offset = 0; offset <= span && out.length < limit; offset++) {
        const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset);
        if (r.days && r.days.length > 0 && !r.days.includes(d.getDay())) continue;
        const at = occurrenceAt(d.getFullYear(), d.getMonth(), d.getDate(), r.time);
        if (at != null && at >= nowMs && at < windowEnd) {
          out.push({ id: r.id, label: r.label, at, time: r.time, recurring: true });
        }
      }
    }
  }
  return out.sort((a, b) => a.at - b.at).slice(0, agendaLimit);
}

/** A spoken summary of the upcoming agenda, using relative day words (aujourd'hui/demain) when close. */
export function describeAgendaForSpeech(agenda: AgendaEntry[], nowMs: number): string {
  if (agenda.length === 0) return "Tu n'as rien de prévu dans cette période.";
  const n = new Date(nowMs);
  const todayKey = localDateKey(n);
  const tomorrowKey = localDateKey(new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1));
  const limit = outputPresentationConfig().CODEBUDDY_OUTPUT_SPOKEN_MAX_ITEMS;
  const items = agenda.slice(0, limit).map((e) => {
    const d = new Date(e.at);
    const dk = localDateKey(d);
    const when =
      dk === todayKey ? "aujourd'hui" : dk === tomorrowKey ? 'demain' : FR_DAY_NAMES[d.getDay()];
    return `${e.label} ${when} à ${e.time}`;
  });
  const head =
    agenda.length === 1 ? 'Tu as un rappel à venir :' : `Tu as ${agenda.length} rappels à venir :`;
  const tail = agenda.length > limit ? ` … et ${agenda.length - limit} autres.` : '.';
  return renderOutput(`${head} ${items.join('. ')}${tail}`, 'spoken');
}

/** A spoken summary of the active reminders (bounded), or a gentle "none" line. */
export function describeRemindersForSpeech(reminders: Reminder[]): string {
  const active = reminders.filter((r) => r.enabled);
  if (active.length === 0) return "Tu n'as aucun rappel actif pour le moment.";
  const limit = outputPresentationConfig().CODEBUDDY_OUTPUT_SPOKEN_MAX_ITEMS;
  const items = active.slice(0, limit).map((r) => `${r.label} à ${r.time} ${reminderCadencePhrase(r)}`);
  const head = active.length === 1 ? 'Tu as un rappel :' : `Tu as ${active.length} rappels :`;
  const tail = active.length > limit ? ` … et ${active.length - limit} autres.` : '.';
  return renderOutput(`${head} ${items.join('. ')}${tail}`, 'spoken');
}

export interface ReminderVoiceDeps {
  /** Speak a line aloud (required). */
  speak: (text: string) => Promise<void | boolean>;
  /** Store ops — default to the real store; injectable for tests. */
  list?: () => Promise<Reminder[]>;
  remove?: (id: string) => Promise<boolean>;
  disable?: (id: string) => Promise<Reminder | null>;
  /** Clock for the agenda window (tests). Default Date.now(). */
  now?: number;
}

/**
 * Handle a spoken reminder-management command end to end (parse → match → act → speak). Returns true
 * if the utterance WAS such a command (handled), false otherwise so the caller falls through to
 * create/ack/reply. Never-throws.
 */
export async function handleReminderVoiceCommand(
  text: string,
  deps: ReminderVoiceDeps
): Promise<boolean> {
  const cmd = parseReminderCommand(text);
  if (!cmd) return false;
  try {
    const reminders = await (deps.list ?? listReminders)();
    if (cmd.kind === 'list') {
      await deps.speak(describeRemindersForSpeech(reminders));
      return true;
    }
    if (cmd.kind === 'agenda') {
      const now = deps.now ?? Date.now();
      await deps.speak(describeAgendaForSpeech(agendaFor(reminders, now, cmd.days), now));
      return true;
    }
    const match = matchReminderByLabel(
      reminders.filter((r) => r.enabled || cmd.kind === 'remove'),
      cmd.target
    );
    if (!match) {
      await deps.speak(
        cmd.target ? `Je ne trouve pas de rappel « ${cmd.target} ».` : 'De quel rappel parles-tu ?'
      );
      return true;
    }
    if (cmd.kind === 'remove') {
      await (deps.remove ?? removeReminder)(match.id);
      await deps.speak(`C'est fait, j'ai supprimé le rappel : ${match.label}.`);
    } else {
      await (deps.disable ?? ((id: string) => setReminderEnabled(id, false)))(match.id);
      await deps.speak(`D'accord, j'ai désactivé le rappel : ${match.label}.`);
    }
  } catch (err) {
    logger.warn(
      `[reminders] voice command failed: ${err instanceof Error ? err.message : String(err)}`
    );
    await deps.speak("Je n'ai pas réussi à modifier tes rappels, désolée.").catch(() => undefined);
  }
  return true;
}

// ── SNOOZE (defer a fired reminder) ───────────────────────────────────
// "rappelle-moi dans 10 minutes" / "plus tard" while a reminder is pending → re-announce it later
// instead of letting it re-nag then lapse to "missed".

/** Parse a snooze/defer delay (ms) from an utterance, or null. Bare defers default to 10 min. */
export function parseSnooze(text: string): number | null {
  const t = normLabel(text);
  if (!t) return null;
  const m = t.match(/\bdans\s+(\d+)\s*(min|minute|minutes|h|heure|heures)\b/);
  if (m) {
    const n = parseInt(m[1]!, 10);
    const ms = /^h/.test(m[2]!) ? n * 3600_000 : n * 60_000;
    return ms > 0 && ms <= 12 * 3600_000 ? ms : null;
  }
  if (
    /\b(plus tard|repousse|repousser|snooze|tout a l heure|un peu plus tard|dans un moment)\b/.test(
      t
    )
  ) {
    return 10 * 60_000;
  }
  return null;
}

interface SnoozedReminder {
  id: string;
  label: string;
  fireAt: number;
}
const snoozes = new Map<string, SnoozedReminder>();

// Snoozes PERSIST (like the pending-ack registry): a `buddy server` restart between a "dans 10 min"
// deferral and its re-announce must NOT silently drop the reminder — for a meds dose that's a missed
// dose. Mirrored to disk on every mutation and reloaded at runner start.
function snoozesFile(): string {
  return companionStore('CODEBUDDY_REMINDER_SNOOZE_FILE', 'snoozes.json');
}
function saveSnoozes(): Promise<void> {
  return trackWrite(saveSnoozesNow());
}
async function saveSnoozesNow(): Promise<boolean> {
  try {
    const file = snoozesFile();
    await mkdir(join(file, '..'), { recursive: true });
    await writeJsonAtomic(file, [...snoozes.values()], { mode: 0o600 });
    return true;
  } catch (err) {
    logger.warn(
      `[reminders] could not persist snoozes: ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }
}

/** Restore the snooze registry from disk (call at runner start). ENOENT = empty; anything else throws. */
export async function loadSnoozes(): Promise<void> {
  const file = snoozesFile();
  const parsed = await readJsonAtomic<unknown[]>(file, [], {
    mode: 0o600,
    isValid: (value): value is unknown[] => Array.isArray(value),
  });
  const loaded = new Map<string, SnoozedReminder>();
  for (const s of parsed) {
    if (s && typeof (s as SnoozedReminder).id === 'string' && Number.isFinite((s as SnoozedReminder).fireAt)) {
      const snooze = s as SnoozedReminder;
      loaded.set(snooze.id, {
        id: snooze.id,
        label: typeof snooze.label === 'string' ? snooze.label : snooze.id,
        fireAt: snooze.fireAt,
      });
    }
  }
  snoozes.clear();
  for (const [id, snooze] of loaded) snoozes.set(id, snooze);
}

/** Schedule a reminder to re-announce at `fireAtMs`. */
export function snoozeReminder(id: string, label: string, fireAtMs: number): void {
  snoozes.set(id, { id, label, fireAt: fireAtMs });
  void saveSnoozes();
}
/** Snoozed reminders now due to re-announce (peek — consume only after a successful announcement). */
export function dueSnoozes(nowMs: number): Array<{ id: string; label: string }> {
  return [...snoozes.values()]
    .filter((s) => nowMs >= s.fireAt)
    .map((s) => ({ id: s.id, label: s.label }));
}
/** Drop a snooze after it was actually announced. Restores it if the durable write fails. */
export async function consumeSnooze(id: string): Promise<boolean> {
  const existing = snoozes.get(id);
  if (!existing) return true;
  snoozes.delete(id);
  const persisted = await saveSnoozesNow();
  if (!persisted) {
    snoozes.set(id, existing);
    logger.warn(`[reminders] snooze consume not durable for ${id}; restoring`);
    return false;
  }
  return true;
}
/** Test seam. */
export function resetSnoozes(): void {
  snoozes.clear();
}

/**
 * If `text` is a snooze AND a reminder is currently pending its ack, defer that reminder: close its
 * ack and schedule a re-announce. Returns the deferral (for the spoken confirmation) or null.
 * The durable snooze write happens BEFORE closeAck; a failed write leaves the ack open and
 * returns null so the voice path does not promise a later reminder.
 */
export async function snoozePending(
  text: string,
  nowMs: number
): Promise<{ id: string; label: string; delayMs: number } | null> {
  const delayMs = parseSnooze(text);
  if (delayMs == null) return null;
  const target = pendingAcks(nowMs)[0]; // most-recently-fired pending
  if (!target) return null;
  snoozes.set(target.id, { id: target.id, label: target.label, fireAt: nowMs + delayMs });
  const persisted = await saveSnoozesNow();
  if (!persisted) {
    snoozes.delete(target.id);
    logger.warn(`[reminders] snooze not durable for ${target.id}; leaving ack open`);
    return null;
  }
  closeAck(target.id);
  return { id: target.id, label: target.label, delayMs };
}

/** A reminder response is never evidence that the speaker addressed Lisa. */
export function bypassesAddressGate(_text: string, _nowMs: number): boolean {
  return false;
}

/** True when the utterance is a snooze AND a reminder is pending (for the voice shortcut gate). */
export function isSnoozeCommand(text: string, nowMs: number): boolean {
  return parseSnooze(text) != null && pendingAcks(nowMs).length > 0;
}

// ── UNDO (revert the just-created reminder) ───────────────────────────
// The confirm-and-await flow, ambient-style: the creation confirmation already
// reads the label + cadence back; a bare "annule" / "c'est pas ça" within the
// window removes what was just created — a natural spoken correction instead of
// a blocking "confirme ?" dialog. In-memory only: the window is short, and a
// server restart inside it simply forfeits the shortcut (unlike snoozes, no
// meds dose depends on it).

interface UndoableCreation {
  id: string;
  label: string;
  atMs: number;
}
let lastCreated: UndoableCreation | null = null;

/** How long a voice-created reminder stays revocable by a bare "annule" (default 2 min). */
export function undoWindowMs(): number {
  const n = Number(process.env.CODEBUDDY_REMINDER_UNDO_WINDOW_MS);
  return Number.isFinite(n) && n > 0 ? n : 120_000;
}

/** Record a VOICE-created reminder as undo-able (call right after addReminder). */
export function noteCreatedForUndo(r: Pick<Reminder, 'id' | 'label'>, nowMs: number): void {
  lastCreated = { id: r.id, label: r.label, atMs: nowMs };
}

const UNDO_RE =
  /\b(annule|annuler|annule ca|efface|oublie|c est pas ca|pas ca|non non|je me suis trompe|erreur)\b/;

/**
 * Is this utterance a BARE spoken correction? A targeted "supprime le rappel du
 * train" is parseReminderCommand's job (the text contains "rappel"), and a long
 * sentence is conversation — only a short bare "annule"-class phrase counts.
 */
export function parseUndo(text: string): boolean {
  const t = normLabel(text);
  if (!t) return false;
  if (/\brappels?\b/.test(t)) return false; // targeted management, not a bare undo
  if (t.split(' ').filter(Boolean).length > 6) return false; // long → conversation
  return UNDO_RE.test(t);
}

/**
 * If `text` is a bare undo and a reminder was voice-created within the window,
 * consume the undo slot and return the creation to revert. Pure decision — the
 * caller performs the store removal + spoken confirmation.
 */
export function undoPending(text: string, nowMs: number): { id: string; label: string } | null {
  if (!parseUndo(text)) return null;
  if (!lastCreated || nowMs - lastCreated.atMs > undoWindowMs()) return null;
  const undone = { id: lastCreated.id, label: lastCreated.label };
  lastCreated = null;
  return undone;
}

/** True when the utterance would undo a fresh creation (for the voice shortcut gate). */
export function isUndoCommand(text: string, nowMs: number): boolean {
  return parseUndo(text) && lastCreated !== null && nowMs - lastCreated.atMs <= undoWindowMs();
}

/** Inspect the undo target without consuming it; confirmation must bind to this same creation. */
export function peekUndo(text: string, nowMs: number): { id: string; label: string } | null {
  return isUndoCommand(text, nowMs) && lastCreated
    ? { id: lastCreated.id, label: lastCreated.label }
    : null;
}

/** Test seam. */
export function resetUndo(): void {
  lastCreated = null;
}
