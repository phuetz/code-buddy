/**
 * Dreaming — heartbeat-paced memory consolidation. Every N beats, the short-term
 * sensory buffer is drained and consolidated into a compact "dream" summary
 * (counts by kind, salient events, time window, average load) appended to a
 * long-term dream journal. The heartbeat-paced analogue of OpenClaw's dreaming
 * (short-term recall → consolidated long-term memory).
 *
 * @module sensory/dreaming
 */

import { appendFile, mkdir, readdir, stat, rename } from 'fs/promises';
import { createHash } from 'node:crypto';
import path from 'path';

import { getSensoryMemory } from './sensory-memory.js';
import { logger } from '../utils/logger.js';
import { readJsonAtomic, readJsonLinesAtomic, writeJsonAtomic } from '../utils/atomic-write.js';
import type { Perception } from './reactions.js';

const SALIENT_THRESHOLD = 128;
export const DARK_SCENE_SALIENCE = 64;

/** Opt-in gate for dreaming curation enhancements (absolute dates, contradiction archiving, recurring lessons). */
export function isDreamCurationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEBUDDY_DREAM_CURATION === 'true';
}

function formatCalendarIsoDate(baseMs: number, deltaDays: number, timeZone?: string): string | null {
  if (!Number.isSafeInteger(deltaDays)) return null;
  const d = new Date(baseMs);
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(d);
      const year = Number.parseInt(parts.find((p) => p.type === 'year')?.value ?? '', 10);
      const month = Number.parseInt(parts.find((p) => p.type === 'month')?.value ?? '', 10);
      const day = Number.parseInt(parts.find((p) => p.type === 'day')?.value ?? '', 10);
      if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)) {
        const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
        return Number.isFinite(shifted.getTime()) ? shifted.toISOString().slice(0, 10) : null;
      }
    } catch {
      /* fallback to local calendar below */
    }
  }
  const shifted = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate() + deltaDays));
  return Number.isFinite(shifted.getTime()) ? shifted.toISOString().slice(0, 10) : null;
}

const RELATIVE_DATE_RULES: Array<{ pattern: RegExp; deltaDays: (match: RegExpExecArray) => number }> = [
  // French multi-word / compound expressions first
  {
    pattern: /(?<![\p{L}\p{N}_-])apr[èe]s[- ]demain(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => 2,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])avant[- ]hier(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => -2,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])la\s+semaine\s+prochaine(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => 7,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])la\s+semaine\s+derni[èe]re(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => -7,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])dans\s+(\d+)\s+jours?(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: (m) => Number.parseInt(m[1] ?? '0', 10),
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])il\s+y\s+a\s+(\d+)\s+jours?(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: (m) => -Number.parseInt(m[1] ?? '0', 10),
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])(?:aujourd['’ ]hui|ce\s+soir|ce\s+matin)(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => 0,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])demain(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => 1,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])hier(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => -1,
  },
  // English multi-word expressions first
  {
    pattern: /(?<![\p{L}\p{N}_-])(?:the\s+)?day\s+after\s+tomorrow(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => 2,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])(?:the\s+)?day\s+before\s+yesterday(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => -2,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])next\s+week(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => 7,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])last\s+week(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => -7,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])in\s+(\d+)\s+days?(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: (m) => Number.parseInt(m[1] ?? '0', 10),
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])(\d+)\s+days?\s+ago(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: (m) => -Number.parseInt(m[1] ?? '0', 10),
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])(?:today|tonight|this\s+morning|this\s+evening)(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => 0,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])tomorrow(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => 1,
  },
  {
    pattern: /(?<![\p{L}\p{N}_-])yesterday(?![\p{L}\p{N}_-])(?!\s*[([][0-9]{4}-[0-9]{2}-[0-9]{2}[)\]])/giu,
    deltaDays: () => -1,
  },
];

/**
 * Pure function: convert relative date expressions (FR and EN) into absolute
 * ISO dates (`YYYY-MM-DD`) anchored on the memory's timestamp (`anchor`).
 */
export function resolveRelativeDates(
  text: string,
  anchor: number | Date,
  options: { timeZone?: string } = {},
): string {
  if (!text) return text;
  const baseMs = typeof anchor === 'number' ? anchor : anchor.getTime();
  if (!Number.isFinite(baseMs)) return text;

  let out = text;
  for (const rule of RELATIVE_DATE_RULES) {
    out = out.replace(rule.pattern, (...args) => {
      const fullMatch = args[0] as string;
      const fakeExec = args as unknown as RegExpExecArray;
      const iso = formatCalendarIsoDate(baseMs, rule.deltaDays(fakeExec), options.timeZone);
      return iso === null ? fullMatch : `${fullMatch} (${iso})`;
    });
  }
  return out;
}

export interface ContradictionMemoryItem {
  key: string;
  value: string;
  subject?: string;
  updatedAtMs: number;
  category?: string;
  tags?: string[];
}

export interface ArchivedContradiction {
  id: string;
  key: string;
  subject: string;
  archivedValue: string;
  archivedUpdatedAtMs: number;
  winningKey: string;
  winningValue: string;
  winningUpdatedAtMs: number;
  archivedAt: string;
  archiveDate: string;
  reason: string;
  category?: string;
  tags?: string[];
}

const SUBJECT_STOPWORDS = new Set([
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'd', 'au', 'aux', 'ce', 'cet', 'cette', 'ces',
  'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa', 'ses', 'notre', 'nos', 'votre', 'vos', 'on',
  'sur', 'dans', 'pour', 'par', 'avec', 'sans', 'sous', 'vers', 'chez', 'entre', 'et', 'ou', 'mais',
  'que', 'qui', 'quoi', 'dont', 'est', 'sont', 'etre', 'avoir', 'fait', 'faire', 'plus', 'moins',
  'toujours', 'jamais', 'finalement', 'non', 'oui', 'ne', 'pas', 'ni', 'aucun', 'aucune',
  'activer', 'desactiver', 'afficher', 'masquer', 'utiliser', 'garder', 'garde', 'mettre', 'laisser',
  'passe', 'passer', 'change', 'changer', 'bleu', 'rouge', 'vert', 'noir', 'blanc', 'matin', 'soir',
  'vrai', 'faux', 'true', 'false', 'off',
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'for', 'with', 'without', 'by', 'at', 'from', 'and', 'or',
  'is', 'are', 'be', 'been', 'have', 'has', 'do', 'does', 'did', 'not', 'no', 'never', 'always',
  'enable', 'disable', 'use', 'keep', 'set', 'show', 'hide', 'actually', 'instead', 'rather', 'than',
]);

function normalizeForComparison(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]/g, ' ')
    .replace(/[^\p{L}\p{N}\s:-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function canonicalMemoryKey(key: string): string {
  return normalizeForComparison(key)
    .replace(/[-_](?:\d+|maj|new|bis|update|updated|v\d+)$/i, '')
    .trim();
}

function extractSubjectTokens(item: Pick<ContradictionMemoryItem, 'key' | 'value' | 'subject'>): string[] {
  const source = item.subject ? `${item.subject} ${item.value}` : item.value;
  const norm = normalizeForComparison(source);
  const tokens = norm
    .split(' ')
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !SUBJECT_STOPWORDS.has(t) && !/^\d+$/.test(t));
  return [...new Set(tokens)];
}

function hasNegationMarker(normalized: string): boolean {
  return /\b(ne\s+\w+\s+(?:pas|plus|jamais)|ne\s+(?:pas|plus|jamais)|n\s+\w+\s+(?:pas|plus|jamais)|jamais|aucun|aucune|desactiver|interdire|arreter|masquer|stop|never|no\s+longer|do\s+not|don\s+t|doesn\s+t|didn\s+t|disable|off|false)\b/.test(
    normalized,
  );
}

function hasReplacementMarker(normalized: string): boolean {
  return /\b(finalement|au\s+lieu\s+de|plutot\s+que|remplacer|correction|actually|instead\s+of|rather\s+than)\b|^(?:non|no)\b/.test(
    normalized,
  );
}

function hasConflictingScalarValues(olderNorm: string, newerNorm: string): boolean {
  const numRe = /\b\d+(?:h\d*|\s*:\s*\d+)?\b/g;
  const olderNums = olderNorm.match(numRe) ?? [];
  const newerNums = newerNorm.match(numRe) ?? [];
  if (olderNums.length > 0 && newerNums.length > 0 && olderNums.join(',') !== newerNums.join(',')) {
    return true;
  }
  const antonymPairs: Array<[RegExp, RegExp]> = [
    [/\bmatin\b/, /\bsoir\b/],
    [/\bvrai\b/, /\bfaux\b/],
    [/\btrue\b/, /\bfalse\b/],
    [/\bon\b/, /\boff\b/],
    [/\blocal\b/, /\bcloud\b/],
    [/\bbleu\b/, /\b(?:rouge|vert|noir|blanc)\b/],
    [/\bactiver\b/, /\bdesactiver\b/],
    [/\benable\b/, /\bdisable\b/],
  ];
  for (const [left, right] of antonymPairs) {
    if ((left.test(olderNorm) && right.test(newerNorm)) || (right.test(olderNorm) && left.test(newerNorm))) {
      return true;
    }
  }
  return false;
}

/**
 * Pure contradiction detector: determines whether two memories refer to the same
 * subject and contradict each other.
 */
export function detectMemoryContradiction(
  older: ContradictionMemoryItem,
  newer: ContradictionMemoryItem,
): { contradicted: boolean; subject: string; reason: string } {
  const olderNorm = normalizeForComparison(older.value);
  const newerNorm = normalizeForComparison(newer.value);
  if (!olderNorm || !newerNorm || olderNorm === newerNorm) {
    return { contradicted: false, subject: '', reason: '' };
  }

  const olderTokens = extractSubjectTokens(older);
  const newerTokens = extractSubjectTokens(newer);
  const shared = olderTokens.filter((t) => newerTokens.includes(t));

  const explicitSameSubject =
    Boolean(older.subject && newer.subject) &&
    normalizeForComparison(older.subject!) === normalizeForComparison(newer.subject!);

  const canonicalOlderKey = canonicalMemoryKey(older.key);
  const canonicalNewerKey = canonicalMemoryKey(newer.key);
  const sameCanonicalKey =
    older.key === newer.key || (Boolean(canonicalOlderKey) && canonicalOlderKey === canonicalNewerKey);

  const olderKeyPrefix = older.key.includes(':') ? older.key.split(':')[0] : '';
  const newerKeyPrefix = newer.key.includes(':') ? newer.key.split(':')[0] : '';
  const distinctNamespacedSubkeys =
    Boolean(olderKeyPrefix) && olderKeyPrefix === newerKeyPrefix && !sameCanonicalKey;

  const minLen = Math.min(olderTokens.length, newerTokens.length);
  const strongOverlap =
    !distinctNamespacedSubkeys &&
    minLen >= 2 &&
    shared.length >= 2 &&
    shared.length / minLen >= 0.66;

  if (!explicitSameSubject && !sameCanonicalKey && !strongOverlap) {
    return { contradicted: false, subject: '', reason: '' };
  }

  const subject =
    older.subject?.trim() ||
    newer.subject?.trim() ||
    (shared.length > 0 ? shared.slice(0, 4).join(' ') : older.key);

  const olderNeg = hasNegationMarker(olderNorm);
  const newerNeg = hasNegationMarker(newerNorm);
  const replacement = hasReplacementMarker(newerNorm);
  const scalarConflict = hasConflictingScalarValues(olderNorm, newerNorm);

  if (olderNeg !== newerNeg) {
    return {
      contradicted: true,
      subject,
      reason: `Contradiction sur le sujet « ${subject} » : polarité opposée entre l'ancien souvenir et le plus récent`,
    };
  }
  if (replacement) {
    return {
      contradicted: true,
      subject,
      reason: `Contradiction sur le sujet « ${subject} » : rectificatif explicite dans le souvenir plus récent`,
    };
  }
  if (scalarConflict || older.key === newer.key) {
    return {
      contradicted: true,
      subject,
      reason: `Contradiction sur le sujet « ${subject} » : valeur mise à jour par un souvenir plus récent`,
    };
  }

  return { contradicted: false, subject: '', reason: '' };
}

export function getDatedContradictionArchivePath(cwd: string, now: number | Date): string {
  const baseMs = typeof now === 'number' ? now : now.getTime();
  const isoDate = formatCalendarIsoDate(Number.isFinite(baseMs) ? baseMs : Date.now(), 0);
  return path.join(cwd, '.codebuddy', 'companion', `contradictions-archive-${isoDate}.json`);
}

function isArchivedContradictionArray(value: unknown): value is ArchivedContradiction[] {
  return Array.isArray(value);
}

/**
 * Resolve contradictions across a collection of memories: the most recent memory
 * wins, and the contradicted older memory is written to a dated reversible archive
 * via `src/utils/atomic-write.ts` (`writeJsonAtomic`).
 */
export async function archiveContradictedMemories(
  items: ContradictionMemoryItem[],
  options: { cwd?: string; now?: number } = {},
): Promise<{
  kept: ContradictionMemoryItem[];
  archived: ArchivedContradiction[];
  archivePath: string | null;
}> {
  const cwd = options.cwd ?? process.cwd();
  const nowMs = options.now ?? Date.now();
  const archiveDate = formatCalendarIsoDate(nowMs, 0) ?? formatCalendarIsoDate(Date.now(), 0)!;
  const archivedAt = new Date(nowMs).toISOString();

  const indexed = items.map((item, idx) => ({ item, idx }));
  indexed.sort((a, b) =>
    a.item.updatedAtMs !== b.item.updatedAtMs ? a.item.updatedAtMs - b.item.updatedAtMs : a.idx - b.idx,
  );

  const archived: ArchivedContradiction[] = [];
  const kept: ContradictionMemoryItem[] = [];

  for (let i = 0; i < indexed.length; i++) {
    const older = indexed[i]!.item;
    let winningMatch: { winner: ContradictionMemoryItem; subject: string; reason: string } | null = null;
    for (let j = indexed.length - 1; j > i; j--) {
      const newer = indexed[j]!.item;
      const verdict = detectMemoryContradiction(older, newer);
      if (verdict.contradicted) {
        winningMatch = { winner: newer, subject: verdict.subject, reason: verdict.reason };
        break;
      }
    }
    if (winningMatch) {
      archived.push({
        id: `${older.key}@${older.updatedAtMs}->${winningMatch.winner.key}@${winningMatch.winner.updatedAtMs}`,
        key: older.key,
        subject: winningMatch.subject,
        archivedValue: older.value,
        archivedUpdatedAtMs: older.updatedAtMs,
        winningKey: winningMatch.winner.key,
        winningValue: winningMatch.winner.value,
        winningUpdatedAtMs: winningMatch.winner.updatedAtMs,
        archivedAt,
        archiveDate,
        reason: winningMatch.reason,
        ...(older.category ? { category: older.category } : {}),
        ...(older.tags?.length ? { tags: [...older.tags] } : {}),
      });
    } else {
      kept.push(older);
    }
  }

  if (archived.length === 0) {
    return { kept, archived: [], archivePath: null };
  }

  const archivePath = getDatedContradictionArchivePath(cwd, nowMs);
  const existing = await readJsonAtomic<ArchivedContradiction[]>(archivePath, [], {
    mode: 0o600,
    isValid: isArchivedContradictionArray,
  });
  const existingIds = new Set(existing.map((e) => e.id));
  const merged = [...existing, ...archived.filter((a) => !existingIds.has(a.id))];
  await writeJsonAtomic(archivePath, merged, { mode: 0o600 });

  return { kept, archived, archivePath };
}

/**
 * List all archived contradictions across dated archive files (newest first).
 */
export async function listArchivedContradictions(
  options: { cwd?: string; archivePath?: string } = {},
): Promise<ArchivedContradiction[]> {
  if (options.archivePath) {
    return readJsonAtomic<ArchivedContradiction[]>(options.archivePath, [], {
      mode: 0o600,
      isValid: isArchivedContradictionArray,
    });
  }
  const dir = path.join(options.cwd ?? process.cwd(), '.codebuddy', 'companion');
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const files = entries
    .filter((name) => /^contradictions-archive-\d{4}-\d{2}-\d{2}\.json$/.test(name))
    .sort()
    .reverse();

  const out: ArchivedContradiction[] = [];
  for (const file of files) {
    const items = await readJsonAtomic<ArchivedContradiction[]>(path.join(dir, file), [], {
      mode: 0o600,
      isValid: isArchivedContradictionArray,
    });
    out.push(...items);
  }
  return out.sort((a, b) => (a.archivedAt < b.archivedAt ? 1 : a.archivedAt > b.archivedAt ? -1 : 0));
}

/**
 * Restore an archived contradicted memory back into PersistentMemoryManager and
 * remove it from its dated archive file via `writeJsonAtomic`.
 */
export async function restoreArchivedContradiction(
  idOrKey: string,
  options: { cwd?: string; archivePath?: string; restoreToMemory?: boolean } = {},
): Promise<ArchivedContradiction | null> {
  const needle = idOrKey.trim();
  if (!needle) return null;

  const cwd = options.cwd ?? process.cwd();
  const dir = path.join(cwd, '.codebuddy', 'companion');
  let candidateFiles: string[] = [];
  if (options.archivePath) {
    candidateFiles = [options.archivePath];
  } else {
    try {
      const entries = await readdir(dir);
      candidateFiles = entries
        .filter((name) => /^contradictions-archive-\d{4}-\d{2}-\d{2}\.json$/.test(name))
        .sort()
        .reverse()
        .map((name) => path.join(dir, name));
    } catch {
      return null;
    }
  }

  for (const filePath of candidateFiles) {
    const items = await readJsonAtomic<ArchivedContradiction[]>(filePath, [], {
      mode: 0o600,
      isValid: isArchivedContradictionArray,
    });
    const matchIndex = items.findIndex(
      (item) => item.id === needle || item.key === needle || item.subject === needle,
    );
    if (matchIndex === -1) continue;

    const target = items[matchIndex]!;
    if (options.restoreToMemory !== false) {
      const { getMemoryManager } = await import('../memory/persistent-memory.js');
      const manager = getMemoryManager();
      await manager.initialize();
      await manager.remember(target.key, target.archivedValue, {
        scope: 'project',
        category: (target.category as 'context' | 'preferences' | 'decisions' | 'patterns' | 'custom') ?? 'context',
        ...(target.tags?.length ? { tags: target.tags } : {}),
      });
    }

    const remaining = items.filter((_, idx) => idx !== matchIndex);
    await writeJsonAtomic(filePath, remaining, { mode: 0o600 });
    return target;
  }

  return null;
}

/**
 * Scan project persistent memory for contradicted entries, archive the older ones
 * reversibly via `archiveContradictedMemories`, then remove the superseded keys.
 */
export async function runContradictionPass(
  options: { cwd?: string; now?: number } = {},
): Promise<ArchivedContradiction[]> {
  try {
    const { getMemoryManager } = await import('../memory/persistent-memory.js');
    const manager = getMemoryManager();
    await manager.initialize();
    const memories = manager
      .listMemories('project')
      .filter((m) => m.key !== 'dream:recent' && m.key !== 'episode:recent');
    if (memories.length < 2) return [];

    const items: ContradictionMemoryItem[] = memories.map((m) => ({
      key: m.key,
      value: m.value,
      updatedAtMs: m.updatedAt.getTime(),
      category: m.category,
      ...(m.tags?.length ? { tags: [...m.tags] } : {}),
    }));

    const { archived } = await archiveContradictedMemories(items, options);
    for (const entry of archived) {
      await manager.forget(entry.key, 'project');
    }
    return archived;
  } catch (err) {
    logger.warn(
      `[dreaming] contradiction pass failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

export interface CorrectionObservation {
  text: string;
  sessionId: string;
  timestampMs?: number;
}

export interface LessonProposal {
  id: string;
  lesson: string;
  normalizedKey: string;
  occurrences: number;
  sessionIds: string[];
  windowTimestamps: number[];
  status: 'pending' | 'promoted' | 'rejected';
  createdAt: number;
  updatedAt: number;
  promotedAt?: number;
}

export function isCorrectionCandidateText(text: string): boolean {
  const norm = normalizeForComparison(text);
  if (!norm) return false;
  return /\b(correction(?:\s+a\s+respecter)?|n\s+utilise\s+jamais|ne\s+jamais|ne\s+\w+\s+jamais|il\s+faut\s+toujours|toujours\s+utiliser|arrete\s+de|interdit\s+de|never\s+use|do\s+not\s+use|don\s+t\s+use|always\s+use|stop\s+using|must\s+not|must\s+always)\b|^(?:non\b|no\b|correction\b)/.test(
    norm,
  );
}

function normalizeCorrectionKey(text: string): string {
  return normalizeForComparison(text)
    .replace(/^(?:correction(?:\s+a\s+respecter)?|non|no|attention)\s*:?\s*/i, '')
    .trim();
}

/**
 * Pure detector for recurring corrections across dreaming/episodic windows.
 * Requires at least `minOccurrences` (default 3) across at least `minSessions`
 * (default 2) distinct sessions.
 */
export function detectRecurringLessonProposals(
  observations: CorrectionObservation[],
  options: { minOccurrences?: number; minSessions?: number; now?: number } = {},
): LessonProposal[] {
  const minOccurrences = options.minOccurrences ?? 3;
  const minSessions = options.minSessions ?? 2;
  const now = options.now ?? Date.now();

  const groups = new Map<
    string,
    {
      lesson: string;
      occurrences: number;
      sessions: Set<string>;
      timestamps: number[];
    }
  >();

  for (const obs of observations) {
    const raw = obs.text?.trim() ?? '';
    const sessionId = obs.sessionId?.trim() ?? '';
    if (!raw || !sessionId || !isCorrectionCandidateText(raw)) continue;

    const key = normalizeCorrectionKey(raw);
    if (!key) continue;

    const existing = groups.get(key);
    const ts = typeof obs.timestampMs === 'number' && Number.isFinite(obs.timestampMs) ? obs.timestampMs : now;
    if (existing) {
      existing.occurrences += 1;
      existing.sessions.add(sessionId);
      existing.timestamps.push(ts);
      existing.lesson = raw;
    } else {
      groups.set(key, {
        lesson: raw,
        occurrences: 1,
        sessions: new Set([sessionId]),
        timestamps: [ts],
      });
    }
  }

  const proposals: LessonProposal[] = [];
  for (const [normalizedKey, group] of groups.entries()) {
    const sessionIds = [...group.sessions];
    if (group.occurrences < minOccurrences || sessionIds.length < minSessions) {
      continue;
    }
    const id = createHash('sha256').update(normalizedKey).digest('hex').slice(0, 12);
    proposals.push({
      id,
      lesson: group.lesson,
      normalizedKey,
      occurrences: group.occurrences,
      sessionIds,
      windowTimestamps: group.timestamps,
      status: 'pending',
      createdAt: group.timestamps[0] ?? now,
      updatedAt: group.timestamps[group.timestamps.length - 1] ?? now,
    });
  }

  return proposals;
}

export function getLessonProposalsPath(cwd: string): string {
  return path.join(cwd, '.codebuddy', 'companion', 'lesson-proposals.json');
}

function isLessonProposalArray(value: unknown): value is LessonProposal[] {
  return Array.isArray(value);
}

function isDreamJournalRecord(value: unknown): value is DreamSummary {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && 'salient' in value);
}

interface EpisodeJournalRecord {
  at?: number;
  sessionId?: string;
  fingerprint?: string;
  corrections?: string[];
  line?: string;
}

function isEpisodeJournalRecord(value: unknown): value is EpisodeJournalRecord {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Scan the full dream and episode journals (beyond the 5-dream `dream:recent`
 * window) and stage recurring corrections (`>= 3` occurrences in `>= 2` distinct
 * sessions) into `.codebuddy/companion/lesson-proposals.json` with `status: 'pending'`.
 * Never auto-promotes to persistent memory.
 */
export async function stageRecurringLessonProposals(
  options: { cwd?: string; now?: number } = {},
): Promise<LessonProposal[]> {
  try {
    const cwd = options.cwd ?? process.cwd();
    const now = options.now ?? Date.now();
    const dir = path.join(cwd, '.codebuddy', 'companion');

    const dreams1 = await readJsonLinesAtomic<DreamSummary>(
      path.join(dir, 'dreams.jsonl.1'),
      [],
      isDreamJournalRecord,
    );
    const dreams0 = await readJsonLinesAtomic<DreamSummary>(
      path.join(dir, 'dreams.jsonl'),
      [],
      isDreamJournalRecord,
    );
    const episodes1 = await readJsonLinesAtomic<EpisodeJournalRecord>(
      path.join(dir, 'episodes.jsonl.1'),
      [],
      isEpisodeJournalRecord,
    );
    const episodes0 = await readJsonLinesAtomic<EpisodeJournalRecord>(
      path.join(dir, 'episodes.jsonl'),
      [],
      isEpisodeJournalRecord,
    );

    const observations: CorrectionObservation[] = [];
    const seenKeyAndTs = new Set<string>();

    for (const dream of [...dreams1, ...dreams0]) {
      const seenInWindow = new Set<string>();
      const fallbackDreamSession =
        dream.windowStartMs != null || dream.dreamedAt != null
          ? `dream-${dream.windowStartMs ?? dream.dreamedAt}`
          : '';
      const dreamTs = dream.windowEndMs ?? dream.windowStartMs ?? dream.dreamedAt ?? now;
      for (const s of dream.salient ?? []) {
        const detail = s.detail?.trim() ?? '';
        const sessionId = (s.sessionId ?? dream.sessionId ?? fallbackDreamSession).trim();
        if (!detail || !sessionId || !isCorrectionCandidateText(detail)) continue;
        const normKey = normalizeCorrectionKey(detail);
        if (seenInWindow.has(normKey)) continue;
        seenInWindow.add(normKey);
        seenKeyAndTs.add(`${normKey}@${dreamTs}`);
        observations.push({
          text: detail,
          sessionId,
          timestampMs: dreamTs,
        });
      }
    }

    for (const ep of [...episodes1, ...episodes0]) {
      const fallbackEpSession = ep.fingerprint
        ? `ep-${ep.fingerprint.slice(0, 12)}`
        : ep.at != null
          ? `ep-${ep.at}`
          : '';
      const sessionId = (ep.sessionId ?? fallbackEpSession).trim();
      if (!sessionId) continue;
      const epTs = ep.at ?? now;
      const candidates = ep.corrections?.length ? ep.corrections : ep.line ? [ep.line] : [];
      const seenInEpisode = new Set<string>();
      for (const c of candidates) {
        const text = c.trim();
        if (!text || !isCorrectionCandidateText(text)) continue;
        const normKey = normalizeCorrectionKey(text);
        if (seenInEpisode.has(normKey)) continue;
        seenInEpisode.add(normKey);
        if (seenKeyAndTs.has(`${normKey}@${epTs}`)) continue;
        seenKeyAndTs.add(`${normKey}@${epTs}`);
        observations.push({
          text,
          sessionId,
          timestampMs: epTs,
        });
      }
    }

    const detected = detectRecurringLessonProposals(observations, { now });
    if (detected.length === 0) return [];

    const proposalsPath = getLessonProposalsPath(cwd);
    const existing = await readJsonAtomic<LessonProposal[]>(proposalsPath, [], {
      mode: 0o600,
      isValid: isLessonProposalArray,
    });
    const byId = new Map<string, LessonProposal>(existing.map((p) => [p.id, p]));

    for (const prop of detected) {
      const prev = byId.get(prop.id);
      if (prev) {
        byId.set(prop.id, {
          ...prop,
          status: prev.status,
          createdAt: prev.createdAt,
          ...(prev.promotedAt ? { promotedAt: prev.promotedAt } : {}),
        });
      } else {
        byId.set(prop.id, prop);
      }
    }

    const merged = [...byId.values()];
    await writeJsonAtomic(proposalsPath, merged, { mode: 0o600 });
    return merged.filter((p) => p.status === 'pending');
  } catch (err) {
    logger.warn(
      `[dreaming] could not stage recurring lesson proposals: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

export async function listLessonProposals(
  options: { cwd?: string; status?: LessonProposal['status'] } = {},
): Promise<LessonProposal[]> {
  const proposalsPath = getLessonProposalsPath(options.cwd ?? process.cwd());
  const all = await readJsonAtomic<LessonProposal[]>(proposalsPath, [], {
    mode: 0o600,
    isValid: isLessonProposalArray,
  });
  return options.status ? all.filter((p) => p.status === options.status) : all;
}

/**
 * Human-gated promotion: explicitly approve a pending lesson proposal from the
 * staging sas and write it to persistent memory.
 */
export async function promoteLessonProposal(
  proposalIdOrKey: string,
  options: { cwd?: string; now?: number } = {},
): Promise<LessonProposal | null> {
  const needle = proposalIdOrKey.trim();
  if (!needle) return null;

  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? Date.now();
  const proposalsPath = getLessonProposalsPath(cwd);
  const all = await readJsonAtomic<LessonProposal[]>(proposalsPath, [], {
    mode: 0o600,
    isValid: isLessonProposalArray,
  });
  const idx = all.findIndex((p) => p.id === needle || p.normalizedKey === needle);
  if (idx === -1) return null;

  const target: LessonProposal = {
    ...all[idx]!,
    status: 'promoted',
    updatedAt: now,
    promotedAt: now,
  };

  const { getMemoryManager } = await import('../memory/persistent-memory.js');
  const manager = getMemoryManager();
  await manager.initialize();
  await manager.remember(`lesson:${target.id}`, target.lesson, {
    scope: 'project',
    category: 'decisions',
    tags: ['lesson', 'recurring'],
  });

  const updated = [...all];
  updated[idx] = target;
  await writeJsonAtomic(proposalsPath, updated, { mode: 0o600 });
  return target;
}

/** A scene description from an effectively black, nearly motionless frame is not reliable enough
 * to become durable memory. Keep the event in the short-term stream for diagnosis, but do not let
 * a local vision model's guess become a remembered fact. */
export function isDarkScenePerception(
  perception: Pick<Perception, 'modality' | 'kind' | 'payload'>,
): boolean {
  if (perception.modality !== 'vision' || perception.kind !== 'scene_described') return false;
  const payload = perception.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false;
  const values = payload as Record<string, unknown>;
  const meanLuma = values.meanLuma;
  if (typeof meanLuma === 'number' && Number.isFinite(meanLuma)) return meanLuma < 12;
  const motionScore = values.motionScore;
  return typeof motionScore === 'number' && Number.isFinite(motionScore) && motionScore < 0.05;
}

export interface DreamSummary {
  dreamedAt: number;
  windowStartMs: number | null;
  windowEndMs: number | null;
  total: number;
  /** "audio/speech_start" → count, "vital/heartbeat" → count, … */
  byKind: Record<string, number>;
  salient: Array<{
    modality?: string;
    kind?: string;
    salience?: number;
    tsMs?: number;
    detail?: string;
    sessionId?: string;
  }>;
  avgLoad: number | null;
  sessionId?: string;
}

/** Pure consolidation: summarize a window of perceptions into a dream. */
export function consolidate(perceptions: Perception[], now: number): DreamSummary {
  const byKind: Record<string, number> = {};
  const salient: DreamSummary['salient'] = [];
  let loadSum = 0;
  let loadN = 0;
  let minTs: number | null = null;
  let maxTs: number | null = null;

  const curate = isDreamCurationEnabled();

  for (const p of perceptions) {
    const key = `${p.modality}/${p.kind}`;
    byKind[key] = (byKind[key] ?? 0) + 1;
    if ((p.salience ?? 0) >= SALIENT_THRESHOLD && !isDarkScenePerception(p)) {
      const payload = p.payload as Record<string, unknown> | undefined;
      const candidate = payload?.description ?? payload?.text ?? payload?.summary ?? payload?.label;
      const rawDetail = typeof candidate === 'string' ? candidate.replace(/[\r\n]+/g, ' ').trim() : '';
      const anchorTs = typeof p.receivedAt === 'number' ? p.receivedAt : typeof p.tsMs === 'number' ? p.tsMs : now;
      const detail = (curate && rawDetail ? resolveRelativeDates(rawDetail, anchorTs) : rawDetail).slice(0, 200);
      const sessionId =
        curate && typeof payload?.sessionId === 'string' && payload.sessionId.trim()
          ? payload.sessionId.trim()
          : undefined;
      salient.push({
        modality: p.modality,
        kind: p.kind,
        salience: p.salience,
        tsMs: p.tsMs,
        ...(detail ? { detail } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
    }
    const load = (p.payload as { load1?: unknown } | undefined)?.load1;
    if (typeof load === 'number') {
      loadSum += load;
      loadN += 1;
    }
    // Window on the ingest wall-clock (consistent across senses), not the
    // sense-relative tsMs (frame-relative for audio vs unix for vital).
    if (typeof p.receivedAt === 'number') {
      minTs = minTs === null ? p.receivedAt : Math.min(minTs, p.receivedAt);
      maxTs = maxTs === null ? p.receivedAt : Math.max(maxTs, p.receivedAt);
    }
  }

  const boundedSalient = salient.slice(0, 20);
  const explicitWindowSession =
    curate
      ? boundedSalient.find((s) => s.sessionId)?.sessionId ||
        process.env.CODEBUDDY_SESSION_ID?.trim() ||
        ''
      : '';
  const defaultWindowSession = curate
    ? explicitWindowSession ||
      `dream-${minTs ?? now}-${createHash('sha256')
        .update(`${now}:${minTs ?? ''}:${maxTs ?? ''}:${perceptions.length}:${boundedSalient.map((s) => s.detail ?? '').join('|')}`)
        .digest('hex')
        .slice(0, 8)}`
    : undefined;

  return {
    dreamedAt: now,
    windowStartMs: minTs,
    windowEndMs: maxTs,
    total: perceptions.length,
    byKind,
    salient: boundedSalient,
    avgLoad: loadN > 0 ? loadSum / loadN : null,
    ...(defaultWindowSession ? { sessionId: defaultWindowSession } : {}),
  };
}

export interface DreamingOptions {
  cwd?: string;
  now?: number;
  sessionId?: string;
  /** Injectable promotion (tests); defaults to promoteSalientDream. */
  promote?: (summary: DreamSummary) => Promise<void>;
  /** Injectable forgetting pass (tests); defaults to runForgettingPass. */
  forget?: () => Promise<void>;
  /** Override the CODEBUDDY_MEMORY_FORGET env gate (tests). */
  forgettingEnabled?: boolean;
  /** Override the CODEBUDDY_DREAM_REVERIE env gate (tests). */
  reverieEnabled?: boolean;
  /** Injectable associative reverie pass (tests); defaults to runReverieFromDream. */
  reverie?: (summary: DreamSummary) => Promise<void>;
  /** Options forwarded to the associative reverie pass when enabled. */
  reverieOptions?: import('./reverie.js').ReverieOptions;
}

/**
 * One dreaming pass: drain the short-term buffer, consolidate, append to the
 * dream journal, and promote a SALIENT dream into long-term persistent memory.
 * Returns the summary, or null if there was nothing to consolidate.
 */
export async function runDreamingPass(options: DreamingOptions = {}): Promise<DreamSummary | null> {
  const perceptions = getSensoryMemory().drain();
  if (perceptions.length === 0) return null;

  const curate = isDreamCurationEnabled();
  const summary = consolidate(perceptions, options.now ?? Date.now());
  if (curate && options.sessionId?.trim()) {
    summary.sessionId = options.sessionId.trim();
  }
  try {
    const dir = path.join(options.cwd ?? process.cwd(), '.codebuddy', 'companion');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'dreams.jsonl');
    // Rotate when large (the disk-guard lesson): keep one .1 backup, never grow unbounded.
    try {
      const info = await stat(file);
      if (info.size > 512 * 1024) await rename(file, `${file}.1`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      /* no file yet */
    }
    await appendFile(file, `${JSON.stringify(summary)}\n`, 'utf8');
  } catch (err) {
    logger.warn(`[dreaming] could not persist dream: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Deep consolidation — salient dreams become long-term memory the agent reads.
  if (summary.salient.length > 0) {
    await (options.promote ?? promoteSalientDream)(summary);
  }

  if (curate) {
    await runContradictionPass({ cwd: options.cwd, now: summary.dreamedAt });
    await stageRecurringLessonProposals({ cwd: options.cwd, now: summary.dreamedAt });
  }

  // Sleep prunes as well as it consolidates: the Ebbinghaus pass over
  // persistent memory (opt-in — it removes entries, recoverably).
  const forgettingOn = options.forgettingEnabled ?? process.env.CODEBUDDY_MEMORY_FORGET === 'true';
  if (forgettingOn) {
    await (options.forget ?? runForgettingPass)();
  }

  // Associative reverie at rest (opt-in, default OFF => byte-identical).
  const reverieOn =
    options.reverieEnabled ??
    (process.env.CODEBUDDY_DREAM_REVERIE === 'true' ||
      process.env.CODEBUDDY_DREAM_ASSOCIATE === 'true');
  if (reverieOn) {
    if (options.reverie) {
      await options.reverie(summary);
    } else {
      const { runReverieFromDream } = await import('./reverie.js');
      await runReverieFromDream(summary, {
        cwd: options.cwd,
        now: options.now,
        reverieOptions: options.reverieOptions,
      });
    }
  }

  logger.info(
    `[dreaming] consolidated ${summary.total} perception(s) → ${Object.keys(summary.byKind).length} kind(s), ${summary.salient.length} salient, avg load ${summary.avgLoad ?? '?'}`,
  );
  return summary;
}

/**
 * Ebbinghaus forgetting pass over persistent memory (both scopes): what the
 * companion never recalls fades below the retention threshold and is archived
 * (never rm — a sibling `*.archive.md` keeps everything recoverable); what she
 * actually uses is reinforced at recall and survives. Gated behind
 * CODEBUDDY_MEMORY_FORGET=true by the caller. Never throws.
 */
export async function runForgettingPass(): Promise<void> {
  try {
    const { getMemoryManager } = await import('../memory/persistent-memory.js');
    const { resolveForgettingConfig } = await import('../memory/memory-forgetting.js');
    const manager = getMemoryManager();
    await manager.initialize();
    const config = resolveForgettingConfig();
    const project = await manager.applyForgetting('project', { config });
    const user = await manager.applyForgetting('user', { config });
    const faded = project.forgotten.length + user.forgotten.length;
    if (faded > 0) {
      logger.info(`[dreaming] forgetting pass: ${faded} memories faded (archived, recoverable)`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The pass runs every few beats: an unchanged failure used to be warned
    // twice a minute (4 937 times in 36 h), drowning the journal. Warn once per
    // hour per distinct message; repeats stay at debug level.
    const now = Date.now();
    const last = forgettingWarnedAt.get(message);
    if (last === undefined || now - last >= FORGETTING_WARN_EVERY_MS) {
      forgettingWarnedAt.set(message, now);
      logger.warn(`[dreaming] forgetting pass failed: ${message} (repeats silenced for 1 h)`);
    } else {
      logger.debug(`[dreaming] forgetting pass failed again: ${message}`);
    }
  }
}

const FORGETTING_WARN_EVERY_MS = 60 * 60_000;
const forgettingWarnedAt = new Map<string, number>();

/** Test seam: forget which failures were already warned. */
export function resetForgettingWarningsForTests(): void {
  forgettingWarnedAt.clear();
}

/**
 * Promote a salient dream into Code Buddy's persistent memory under a STABLE key
 * (`dream:recent`) containing a bounded list of the five most recent dreams.
 * Never throws.
 */
export async function promoteSalientDream(summary: DreamSummary): Promise<void> {
  try {
    const { getMemoryManager, MemoryWriteRejectedError } = await import('../memory/persistent-memory.js');
    const manager = getMemoryManager();
    await manager.initialize();
    // Cap the kinds string (a daemon could emit many distinct kinds → an
    // oversized write that the memory char-limit would reject).
    const kindEntries = Object.entries(summary.byKind).sort((a, b) => b[1] - a[1]);
    const kinds =
      kindEntries
        .slice(0, 12)
        .map(([k, n]) => `${k}×${n}`)
        .join(', ') + (kindEntries.length > 12 ? `, +${kindEntries.length - 12} more` : '');
    const top = summary.salient
      .slice(0, 5)
      .map((s) => `${s.modality}/${s.kind}${s.detail ? `: ${s.detail.replace(/ ⟐ /g, ' ')}` : ''}`)
      .join(', ');
    const current = `${summary.dreamedAt}: ${summary.total} events (${kinds}); salient: ${top}; avg load ${summary.avgLoad ?? '?'}`.slice(0, 500);
    const previous = manager.recall('dream:recent', 'project');
    const dreams = previous ? previous.split(' ⟐ ') : [];
    const recent = [...dreams, current].slice(-5);
    for (;;) {
      try {
        await manager.remember('dream:recent', recent.join(' ⟐ '), { scope: 'project', category: 'context', tags: ['dream', 'sensory'] });
        break;
      } catch (error) {
        if (!(error instanceof MemoryWriteRejectedError) || error.code !== 'memory_limit_exceeded' || recent.length === 1) throw error;
        recent.shift();
      }
    }
  } catch (err) {
    logger.warn(`[dreaming] could not promote dream to memory: ${err instanceof Error ? err.message : String(err)}`);
  }
}
