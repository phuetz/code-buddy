import { vi } from 'vitest';
import { trustProjectFixtures } from '../helpers/project-trust.js';
import { RunStore } from '../../src/observability/run-store.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  LessonProvenanceIndex,
  getLessonProvenanceIndex,
  resetLessonProvenanceIndex,
} from '../../src/agent/lesson-provenance.js';
import { LessonsTracker } from '../../src/agent/lessons-tracker.js';

function makeWorkDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-prov-'));
  fs.mkdirSync(path.join(dir, '.codebuddy'), { recursive: true });
  return dir;
}

describe('LessonProvenanceIndex', () => {
  let workDir: string;

  beforeEach(() => {
    resetLessonProvenanceIndex();
    workDir = makeWorkDir();
  });

  afterEach(() => {
    resetLessonProvenanceIndex();
    try {
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // ignore
    }
  });

  it('records and returns creation provenance', () => {
    const index = new LessonProvenanceIndex(workDir);
    index.recordCreated('lesson-1', { runId: 'run_a', outcomeId: 'out_1', note: 'from review' });

    const record = index.getProvenance('lesson-1');
    expect(record?.createdBy?.runId).toBe('run_a');
    expect(record?.createdBy?.outcomeId).toBe('out_1');
    expect(record?.createdBy?.note).toBe('from review');
    expect(typeof record?.createdBy?.at).toBe('number');
    expect(record?.usedBy).toEqual([]);
  });

  it('records usage idempotently per (lesson, run)', () => {
    const index = new LessonProvenanceIndex(workDir);
    index.recordUsage('lesson-1', 'run_a');
    index.recordUsage('lesson-1', 'run_a'); // duplicate — ignored
    index.recordUsage('lesson-1', 'run_b');

    const record = index.getProvenance('lesson-1');
    expect(record?.usedBy.map((u) => u.runId)).toEqual(['run_a', 'run_b']);
  });

  it('returns null for an unknown lesson', () => {
    const index = new LessonProvenanceIndex(workDir);
    expect(index.getProvenance('missing')).toBeNull();
  });

  it('persists across instances', () => {
    const first = new LessonProvenanceIndex(workDir);
    first.recordCreated('lesson-1', { runId: 'run_a' });
    first.recordUsage('lesson-1', 'run_b');

    const second = new LessonProvenanceIndex(workDir);
    const record = second.getProvenance('lesson-1');
    expect(record?.createdBy?.runId).toBe('run_a');
    expect(record?.usedBy.map((u) => u.runId)).toEqual(['run_b']);
  });

  it('prunes provenance for lessons that no longer exist', () => {
    const index = new LessonProvenanceIndex(workDir);
    index.recordUsage('keep', 'run_a');
    index.recordUsage('drop', 'run_b');

    const removed = index.prune(['keep']);
    expect(removed).toBe(1);
    expect(index.getProvenance('drop')).toBeNull();
    expect(index.getProvenance('keep')).not.toBeNull();
  });

  it('LessonsTracker.add records created-by provenance when provided', () => {
    const tracker = new LessonsTracker(workDir);
    const lesson = tracker.add('PATTERN', 'always run tests', 'self_observed', 'testing', {
      runId: 'run_x',
      outcomeId: 'out_9',
    });

    const record = getLessonProvenanceIndex(workDir).getProvenance(lesson.id);
    expect(record?.createdBy?.runId).toBe('run_x');
    expect(record?.createdBy?.outcomeId).toBe('out_9');
  });

  it('LessonsTracker.add without provenance does not create a record', () => {
    const tracker = new LessonsTracker(workDir);
    const lesson = tracker.add('INSIGHT', 'a plain lesson', 'manual');
    expect(getLessonProvenanceIndex(workDir).getProvenance(lesson.id)).toBeNull();
  });
});

describe('lesson presentations and outcomes', () => {
  trustProjectFixtures();
  let dir: string;
  let store: RunStore;
  beforeEach(() => {
    dir = makeWorkDir();
    store = new RunStore(path.join(dir, 'runs'));
    vi.stubEnv('CODEBUDDY_LESSON_OUTCOMES', 'true');
    vi.stubEnv('CODEBUDDY_LEARNING_AGENT', 'false');
  });
  afterEach(async () => {
    store.dispose();
    await store.whenStreamsClosed();
    resetLessonProvenanceIndex();
    fs.rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 100 });
    vi.unstubAllEnvs();
  });

  it('joins two runs on a cached block, without credit for cancellation or a dropped item', async () => {
    const tracker = new LessonsTracker(dir);
    const lesson = tracker.add('RULE', 'Use search first', 'manual', 'search');
    const dropped = tracker.add('INSIGHT', 'too long '.repeat(30));
    await tracker.whenWritesComplete();
    const blocks = [];
    const ids = [];
    for (const status of ['completed', 'cancelled'] as const) {
      const id = store.startRun('fixture', { cwd: dir });
      ids.push(id);
      const opts = { maxChars: 80, query: 'inspect', onPresented: await store.lessonObserver(id, dir) };
      blocks.push(tracker.buildContextBlock(opts));
      tracker.buildContextBlock(opts);
      store.emit(id, { type: 'tool_result', data: { toolName: 'search', success: status === 'completed' } });
      store.endRun(id, status);
      await store.whenStreamsClosed();
    }
    expect(blocks[0]).toBe(blocks[1]);
    const index = new LessonProvenanceIndex(dir);
    expect(index.getProvenance(dropped.id)).toBeNull();
    expect(index.getProvenance(lesson.id)?.usedBy).toMatchObject([
      { runId: ids[0], status: 'completed', probablyFollowed: true },
      { runId: ids[1], status: 'cancelled', probablyFollowed: false },
    ]);
    expect(index.getProvenance(lesson.id)?.usedBy.some(u => u.provenOutcomeId)).toBe(false);
    expect(tracker.list()).toHaveLength(2);
  });

  it('rejects shared, mismatched and suspended projects before opening the index', async () => {
    const shared = store.startRun('shared', { cwd: dir, channel: 'http', userId: 'fixture' });
    const local = store.startRun('local', { cwd: dir });
    expect(await store.lessonObserver(shared, dir)).toBeUndefined();
    expect(await store.lessonObserver(local, path.dirname(dir))).toBeUndefined();
    vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', 'true');
    expect(await store.lessonObserver(local, dir)).toBeUndefined();
    vi.stubEnv('CODEBUDDY_HEADLESS_PROJECT_STATE', 'true');
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'false');
    expect(await store.lessonObserver(local, dir)).toBeUndefined();
    expect(fs.existsSync(path.join(dir, '.codebuddy/lessons-provenance.json'))).toBe(false);
  });

  it('keeps task proof separate from application and ignores actions before exposure', async () => {
    const tracker = new LessonsTracker(dir);
    const lesson = tracker.add('RULE', 'Use search first', 'manual', 'search');
    await tracker.whenWritesComplete();
    const id = store.startRun('fixture', { cwd: dir });
    store.emit(id, { type: 'tool_result', data: { toolName: 'search', success: true } });
    tracker.buildContextBlock({ onPresented: await store.lessonObserver(id, dir) });
    store.endRun(id, 'completed', undefined, 'outcome-fixture');
    await store.whenStreamsClosed();
    expect(new LessonProvenanceIndex(dir).getProvenance(lesson.id)?.usedBy).toMatchObject([
      { runId: id, status: 'completed', probablyFollowed: false, provenOutcomeId: 'outcome-fixture' },
    ]);
  });

  it('keeps legacy block, sidecar bytes and decisions when absent or false', async () => {
    const id = store.startRun('fixture', { cwd: dir });
    const singleton = vi.spyOn(RunStore, 'getInstance').mockReturnValue(store);
    const capture = async (value?: string) => {
      vi.stubEnv('CODEBUDDY_LESSON_OUTCOMES', value);
      const tracker = new LessonsTracker(dir);
      const index = getLessonProvenanceIndex(dir);
      index.recordUsage('fixture', 'original');
      const onPresented = vi.fn();
      expect(await store.lessonObserver(id, dir)).toBeUndefined();
      const block = tracker.buildContextBlock({ onPresented });
      expect(block).toContain('fixture');
      expect(onPresented).not.toHaveBeenCalled();
      await vi.dynamicImportSettled();
      expect(index.getProvenance(lesson.id)).toBeNull();
      expect(singleton).not.toHaveBeenCalled();
      return JSON.stringify([block, fs.readFileSync(path.join(dir, '.codebuddy/lessons-provenance.json'), 'utf8')]);
    };
    const tracker = new LessonsTracker(dir);
    const lesson = tracker.add('RULE', 'fixture');
    await tracker.whenWritesComplete();
    try {
      expect(await capture()).toBe(await capture('false'));
      vi.stubEnv('CODEBUDDY_LESSON_OUTCOMES', 'true');
      const onPresented = vi.fn();
      tracker.buildContextBlock({ onPresented });
      expect(onPresented).toHaveBeenCalledWith([expect.objectContaining({ id: lesson.id })]);
    } finally { singleton.mockRestore(); }
  });
});
