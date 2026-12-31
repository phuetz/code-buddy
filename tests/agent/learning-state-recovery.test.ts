import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/utils/logger.js';
import {
  recordLearningSkillUsage,
  runLearningRetrospective,
} from '../../src/agent/learning-agent.js';
import { RunStore } from '../../src/observability/run-store.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

describe('learning state recovery', () => {
  let root: string;
  let store: RunStore | undefined;

  beforeEach(() => {
    root = makeTmpDir('learning-state-recovery-');
  });

  afterEach(async () => {
    store?.dispose();
    await store?.whenStreamsClosed();
    vi.restoreAllMocks();
    removeTmpDir(root);
  });

  function expectPreserved(file: string, damaged: string): void {
    const copies = fs.readdirSync(path.dirname(file))
      .filter(name => name.startsWith(`${path.basename(file)}.unreadable-`));
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(file), copies[0]!), 'utf8')).toBe(damaged);
  }

  function warningsFor(warn: ReturnType<typeof vi.spyOn>, file: string): unknown[][] {
    return warn.mock.calls.filter(call => (call[1] as { path?: string } | undefined)?.path === file);
  }

  it.each(['{"schemaVersion":1,"skills":[', '{"schemaVersion":1,"skills":[null]}'])(
    'warns once and preserves damaged skill usage before rebuilding it (%s)', damaged => {
      const directory = path.join(root, '.codebuddy', 'learning');
      const file = path.join(directory, 'skill-usage.json');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(file, damaged);
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      recordLearningSkillUsage('fixture-skill', { success: true }, root);
      recordLearningSkillUsage('fixture-skill', { success: true }, root);

      expectPreserved(file, damaged);
      expect(warningsFor(warn, file)).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
        skills: [{ invocationCount: 2, skillName: 'fixture-skill' }],
      });
    },
  );

  it.each(['{"schemaVersion":1,"patterns":[', '{"schemaVersion":1,"patterns":[null]}'])(
    'warns once and preserves a damaged pattern library before rebuilding it (%s)', async damaged => {
      const directory = path.join(root, '.codebuddy', 'learning');
      const file = path.join(directory, 'pattern-library.json');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(file, damaged);
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      store = new RunStore(path.join(root, 'runs'));
      const runId = store.startRun('fixture learning run');
      for (const [toolCallId, toolName] of [['one', 'search'], ['two', 'view_file'], ['three', 'bash']]) {
        store.emit(runId, { type: 'tool_call', data: { toolCallId, toolName, args: {} } });
        store.emit(runId, { type: 'tool_result', data: { toolCallId, toolName, success: true } });
      }
      store.endRun(runId, 'completed');
      await store.whenStreamsClosed();

      await runLearningRetrospective(store, runId, { force: true, workDir: root });

      expectPreserved(file, damaged);
      expect(warningsFor(warn, file)).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
        patterns: [expect.objectContaining({ observationCount: 1 })],
      });
    },
  );
});
