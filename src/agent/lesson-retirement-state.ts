import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import { getCodeBuddyProfilePath } from '../utils/codebuddy-home.js';
import { readJsonAtomicSync, writeJsonAtomicSync } from '../utils/atomic-write.js';
import { repositoryStateDirectory } from './economizer/store.js';
import { approvedLessonIds } from './lesson-candidate-store.js';
import type { LessonItem } from './lessons-tracker.js';

export const MIN_SESSIONS = 3;
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const rowSchema = z.object({
  version: hash,
  source: z.enum(['project', 'economizer']),
  evidence: z.array(z.object({
    session: hash,
    run: z.string().regex(/^run_[a-z0-9]+_[a-f0-9]{6}$/).optional(),
  }).strict()).max(MIN_SESSIONS),
  status: z.enum(['pending', 'kept', 'retired', 'restored']),
  reviewedAt: z.number().optional(),
}).strict();
const schema = z.array(rowSchema).max(200);
export type Row = z.infer<typeof rowSchema>;

export function version(item: LessonItem): string {
  return digest(JSON.stringify([item.id, item.category, item.source, item.context, item.content]));
}

export function eligible(item: LessonItem): boolean {
  return item.source === 'self_observed' && item.category !== 'RULE' &&
    !/securit|sécurit|safety|permission|secret|credential|autori[sz]|approv|confirm|sandbox|garde.fou/i
      .test([item.context, item.content].join(' '));
}

export function retirementFile(cwd: string, source: Row['source'] = 'project'): string {
  // Facts share the canonical repository digest. Project lessons stay local to cwd.
  const key = source === 'economizer' ? basename(repositoryStateDirectory(cwd)) : digest(resolve(cwd));
  return getCodeBuddyProfilePath('lesson-retirement', key + '.json');
}

export function readRetirements(file: string): Row[] | null {
  const rows = readJsonAtomicSync<Row[] | null>(file, null, {
    isValid: (value): value is Row[] => schema.safeParse(value).success,
    allowRecovery: candidate => candidate === file + '.bak',
    persistRecovery: false,
  });
  // Missing history is normal. Corrupt history must never become an empty writable ledger.
  return rows ?? (existsSync(file) || existsSync(file + '.bak') ? null : []);
}

/** Called under the journal lock. Keep a complete copy including the latest decision. */
export function writeRetirements(file: string, rows: Row[]): void {
  const checked = schema.parse(rows);
  writeJsonAtomicSync(file, checked);
  writeJsonAtomicSync(file + '.bak', checked);
}

// Applying existing decisions needs neither project writes nor permission to collect evidence.
export function retirementMask(cwd: string, source: Row['source'] = 'project') {
  const approved = source === 'project' ? approvedLessonIds(cwd) : undefined;
  const rows = readRetirements(retirementFile(cwd, source));
  const retired = new Set(rows?.filter(r => r.source === source && r.status === 'retired').map(r => r.version));
  return (item: LessonItem): boolean => !eligible(item) || approved?.has(item.id) === true || (rows !== null && !retired.has(version(item)));
}
