import path from 'path';
import { readJsonAtomicSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import type { LessonCandidate } from './lesson-candidate-queue.js';
import type { LessonCategory } from './lessons-tracker.js';

export const LESSON_CANDIDATE_SCHEMA_VERSION = 1;

const VALID_CATEGORIES: LessonCategory[] = ['PATTERN', 'RULE', 'CONTEXT', 'INSIGHT'];

export interface LessonCandidateFile {
  schemaVersion: typeof LESSON_CANDIDATE_SCHEMA_VERSION;
  candidates: LessonCandidate[];
}

export function normalizeCategory(value: LessonCategory | string): LessonCategory {
  const upper = String(value ?? '').toUpperCase() as LessonCategory;
  if (!VALID_CATEGORIES.includes(upper)) {
    throw new Error(`category must be one of: ${VALID_CATEGORIES.join(', ')}`);
  }
  return upper;
}

function isValidCandidate(value: unknown): value is LessonCandidate {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<LessonCandidate>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.content === 'string' &&
    typeof candidate.category === 'string' &&
    VALID_CATEGORIES.includes(candidate.category as LessonCategory) &&
    (candidate.status === 'pending' || candidate.status === 'approved' || candidate.status === 'discarded')
  );
}

export function lessonCandidateFile(workDir: string): string {
  return path.join(workDir, '.codebuddy', 'lesson-candidates.json');
}

export function readLessonCandidates(file: string, persistRecovery: boolean): LessonCandidate[] {
  try {
    const parsed = readJsonAtomicSync<LessonCandidateFile | null>(file, null, {
      mode: 0o600, persistRecovery,
      isValid: (value): value is LessonCandidateFile => Boolean(
        value && typeof value === 'object' && !Array.isArray(value) &&
        (value as LessonCandidateFile).schemaVersion === LESSON_CANDIDATE_SCHEMA_VERSION &&
        Array.isArray((value as LessonCandidateFile).candidates),
      ),
    });
    return Array.isArray(parsed?.candidates) ? parsed.candidates.filter(isValidCandidate) : [];
  } catch (err) {
    logger.warn('[lesson-candidates] failed to load queue', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/** Retirement reads a fresh snapshot without loading the approval workflow or repairing the queue. */
export function approvedLessonIds(cwd: string) {
  const approved = readLessonCandidates(lessonCandidateFile(cwd), false)
    .filter(candidate => candidate.status === 'approved')
    .sort((a, b) => b.createdAt - a.createdAt);
  return new Set(approved.map(candidate => candidate.approvedLessonId));
}
