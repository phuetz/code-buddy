import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunStore } from '../../src/observability/run-store.js';
import { runLearningRetrospective } from '../../src/agent/learning-agent.js';
import { LessonsTracker } from '../../src/agent/lessons-tracker.js';

describe('retrospective automatic promotion', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('stays off by default and promotes only a recovered failure when explicitly enabled', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-promote-'));
    const store = new RunStore(path.join(dir, 'runs'));
    try {
      const id = store.startRun('Recover a failed read');
      store.emit(id, { type: 'tool_call', data: { toolName: 'view_file', toolCallId: 'one' } });
      store.emit(id, { type: 'tool_result', data: { toolName: 'view_file', toolCallId: 'one', success: false, error: 'file not found' } });
      store.emit(id, { type: 'tool_call', data: { toolName: 'view_file', toolCallId: 'two' } });
      store.emit(id, { type: 'tool_result', data: { toolName: 'view_file', toolCallId: 'two', success: true } });
      store.endRun(id, 'completed');
      await new Promise(resolve => setTimeout(resolve, 60));
      const opts = { force: true, workDir: dir, materializeSkillCandidates: false, saveArtifacts: false };
      vi.stubEnv('CODEBUDDY_LESSON_AUTO_PROMOTE', '');
      await runLearningRetrospective(store, id, opts);
      expect(new LessonsTracker(dir).list()).toHaveLength(0);
      vi.stubEnv('CODEBUDDY_LESSON_AUTO_PROMOTE', 'true');
      await runLearningRetrospective(store, id, opts);
      const lessons = new LessonsTracker(dir).list();
      expect(lessons.some(x => x.content.includes('When a tool fails'))).toBe(true);
      await runLearningRetrospective(store, id, opts);
      expect(new LessonsTracker(dir).list().filter(x => x.content.includes('When a tool fails'))).toHaveLength(1);
    } finally {
      store.dispose();
      await store.whenStreamsClosed();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
