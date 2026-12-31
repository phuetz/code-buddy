import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';
import { getLessonsTracker } from '../../src/agent/lessons-tracker.js';
import { getLessonCandidateQueue, LessonCandidateQueue } from '../../src/agent/lesson-candidate-queue.js';
import { openLessonRetirement } from '../../src/agent/lesson-retirement.js';
import { digest, readRetirements, retirementFile, version, writeRetirements } from '../../src/agent/lesson-retirement-state.js';
import { LessonsSearchTool, LessonsListTool, LessonsGraphTool } from '../../src/tools/registry/lessons-tools.js';
import { openToolReliability } from '../../src/agent/execution/tool-reliability.js';
import { ToolAnalytics } from '../../src/analytics/tool-analytics.js';

trustProjectFixtures();
let dir: string;
beforeEach(() => {
  dir = makeTmpDir('review-state-');
  vi.stubEnv('CODEBUDDY_HOME', join(dir, 'profile'));
  vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', 'true');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTmpDir(dir);
});

async function retire() {
  const tracker = getLessonsTracker(dir);
  const old = tracker.add('PATTERN', 'Use search for old widgets', 'self_observed');
  const current = tracker.add('PATTERN', 'Use search for current widgets', 'self_observed');
  await tracker.whenWritesComplete();
  const review = (await openLessonRetirement(dir))!;
  for (const id of ['one', 'two', 'three']) review.contradiction(old, 'project', id);
  review.decide(old.id, 'accept', 'fixture');
  return { old, current, tracker };
}

it('recovers the latest decision after truncation and retains it through the next observation', async () => {
  const { old, current, tracker } = await retire();
  const file = retirementFile(dir);
  writeFileSync(file, '[{');
  expect.soft(tracker.buildContextBlock()).not.toContain(old.content);
  expect.soft(tracker.buildContextBlock()).toContain(current.content);
  const review = (await openLessonRetirement(dir))!;
  review.contradiction(current, 'project', 'four');
  expect.soft(review.list()).toContainEqual(expect.objectContaining({ id: old.id, status: 'retired' }));
  expect(readFileSync(file, 'utf8')).toContain('retired');
  review.decide(old.id, 'restore', 'fixture');
  writeFileSync(file, '');
  expect(tracker.buildContextBlock()).toContain(old.content);
});

it('does not replace damaged history when even the backup is unreadable', async () => {
  const { old, current, tracker } = await retire();
  const file = retirementFile(dir);
  writeFileSync(file, '[');
  writeFileSync(file + '.bak', '{');
  expect.soft(tracker.buildContextBlock() ?? '').not.toContain(old.content);
  const review = (await openLessonRetirement(dir))!;
  review.contradiction(current, 'project', 'four');
  expect(readFileSync(file, 'utf8')).toBe('[');
});

it('excludes human-approved candidates even when they predate the retirement option', async () => {
  vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', undefined);
  const queue = getLessonCandidateQueue(dir);
  const { candidate } = queue.propose({ category: 'PATTERN', content: 'Use search for widgets' });
  const { lesson } = await queue.approve(candidate.id, { reviewedBy: 'fixture' });
  expect(lesson.source).toBe('self_observed');
  vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', 'true');
  const review = (await openLessonRetirement(dir))!;
  for (const id of ['one', 'two', 'three']) review.contradiction(lesson, 'project', id);
  const file = retirementFile(dir);
  expect(readRetirements(file)).toEqual([]);
  writeRetirements(file, [{
    version: version(lesson), source: 'project', status: 'retired',
    evidence: ['one', 'two', 'three'].map(id => ({ session: digest(id) })),
  }]);
  expect(review.list()).toEqual([]);
  expect(() => review.decide(lesson.id, 'accept', 'fixture')).toThrow();
  const tracker = getLessonsTracker(dir);
  expect.soft(tracker.buildContextBlock()).toContain(lesson.content);
  writeFileSync(file, '[');
  writeFileSync(file + '.bak', '{');
  expect.soft(tracker.buildContextBlock()).toContain(lesson.content);
  for (const tool of [new LessonsSearchTool(), new LessonsListTool(), new LessonsGraphTool()]) {
    const result = await tool.execute({ query: 'widgets', format: 'json', limit: 1 }, { cwd: dir, sessionId: 'fixture' });
    expect.soft(result.output).toContain(lesson.content);
  }
});

it('sees approvals written after the shared queue was loaded', async () => {
  const cached = getLessonCandidateQueue(dir);
  const { candidate } = cached.propose({ category: 'PATTERN', content: 'Use search first' });
  const other = new LessonCandidateQueue(dir);
  const { lesson } = await other.approve(candidate.id, { reviewedBy: 'fixture' });
  expect(cached.get(candidate.id)?.status).toBe('pending');
  expect(LessonCandidateQueue.approvedIds(dir)).toEqual(new Set([lesson.id]));
  expect(cached.get(candidate.id)?.status).toBe('pending');
});

it('reads approvals from backup without repairing either file', async () => {
  const queue = getLessonCandidateQueue(dir);
  const { candidate } = queue.propose({ category: 'PATTERN', content: 'Use search first' });
  const { lesson } = await queue.approve(candidate.id, { reviewedBy: 'fixture' });
  const file = join(dir, '.codebuddy', 'lesson-candidates.json');
  const backup = readFileSync(file);
  writeFileSync(file + '.bak', backup);
  writeFileSync(file, '{');
  expect(LessonCandidateQueue.approvedIds(dir)).toEqual(new Set([lesson.id]));
  expect(readFileSync(file, 'utf8')).toBe('{');
  expect(readFileSync(file + '.bak')).toEqual(backup);
});

it('filters search, list and graph before limiting without deleting the original', async () => {
  const { old, current, tracker } = await retire();
  expect(tracker.list()[0]?.id).toBe(old.id);
  for (const tool of [new LessonsSearchTool(), new LessonsListTool(), new LessonsGraphTool()]) {
    const result = await tool.execute({ query: 'widgets', format: 'json', limit: 1 }, { cwd: dir, sessionId: 'fixture' });
    expect(result.output).toContain(current.content);
    expect.soft(result.output).not.toContain(old.content);
  }
  expect(tracker.get(old.id)?.content).toBe(old.content);
  vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', undefined);
  expect(tracker.buildContextBlock()).toContain(old.content);
});

it('replays only this project without loading or saving shared analytics', async () => {
  const save = vi.spyOn(ToolAnalytics.prototype, 'save');
  const load = vi.spyOn(ToolAnalytics.prototype, 'load');
  const sample = (await openToolReliability(dir))!;
  for (let i = 0; i < 5; i++) sample.record('search', true, 10);
  expect((await openToolReliability(dir))?.scores.has('search')).toBe(true);
  expect((await openToolReliability(join(dir, 'profile')))?.scores.size).toBe(0);
  expect(load).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});
