/**
 * Cloud Agent Runner — Unit tests
 *
 * Tests task submission, lifecycle tracking, cancellation,
 * timeout handling, and result persistence.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  CloudAgentRunner,
  resetCloudAgentRunner,
  type CloudTaskConfig,
} from '../../src/cloud/cloud-agent-runner.js';
import { removeTestDir } from '../helpers/tmp.js';

const { chat } = vi.hoisted(() => ({ chat: vi.fn() }));

vi.mock('../../src/commands/llm-provider-resolution.js', () => ({
  resolveCommandProvider: ({ explicitModel }: { explicitModel?: string }) => ({
    apiKey: 'fixture-only', model: explicitModel || 'fixture-model', baseURL: 'http://127.0.0.1:1234/v1',
  }),
}));

// ──────────────────────────────────────────────────────────────────
// Mocks
// ──────────────────────────────────────────────────────────────────

// Mock the RunStore
const mockRunStore = {
  startRun: vi.fn().mockReturnValue('run_test123'),
  endRun: vi.fn(),
  emit: vi.fn(),
  getInstance: vi.fn(),
  getEvents: vi.fn().mockReturnValue([
    { ts: Date.now(), runId: 'run_test123', type: 'run_start', data: { objective: 'test' } },
    { ts: Date.now(), runId: 'run_test123', type: 'step_start', data: { round: 1 } },
  ]),
};

vi.mock('../../src/observability/run-store.js', () => ({
  RunStore: {
    getInstance: () => mockRunStore,
  },
}));

// Mock the logger
vi.mock('../../src/utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// Mock the headless tool executor
vi.mock('../../src/cloud/headless-tool-executor.js', () => ({
  executeToolHeadless: vi.fn().mockResolvedValue({
    success: true,
    output: 'Tool executed successfully',
  }),
}));

// Mock the LLM client — returns a response with no tool calls (single turn)
vi.mock('../../src/codebuddy/client.js', () => ({
  CodeBuddyClient: class { chat = chat; },
}));

const completedResponse = {
  choices: [{ message: { role: 'assistant', content: 'Task completed successfully. I have analyzed the code.' } }],
  usage: { prompt_tokens: 100, completion_tokens: 50 },
};

// Mock the tool definitions
vi.mock('../../src/codebuddy/tools.js', () => ({
  getAllCodeBuddyTools: vi.fn().mockReturnValue([
    { type: 'function', function: { name: 'read_file', description: 'Read a file' } },
  ]),
}));

// Mock the system prompt
vi.mock('../../src/prompts/system-base.js', () => ({
  getSystemPromptForMode: vi.fn().mockReturnValue('You are a helpful coding assistant.'),
}));

// ──────────────────────────────────────────────────────────────────
// Test Suite
// ──────────────────────────────────────────────────────────────────

describe('CloudAgentRunner', () => {
  let runner: CloudAgentRunner;
  let testDir: string;

  beforeEach(() => {
    testDir = path.join(os.tmpdir(), `cloud-test-${Date.now()}`);
    fs.mkdirSync(testDir, { recursive: true });
    runner = new CloudAgentRunner(testDir);
    vi.clearAllMocks();
    chat.mockReset().mockResolvedValue(completedResponse);
  });

  afterEach(() => {
    resetCloudAgentRunner();
    try {
      removeTestDir(testDir);
    } catch {
      // Ignore cleanup errors
    }
  });

  // ────────────────────────────────────────────────────────────────
  // Task Submission
  // ────────────────────────────────────────────────────────────────

  describe('submitTask', () => {
    it('persists no-response failure and clears its error after a successful child replay', async () => {
      const taskId = 'ctask_replay';
      const config = { goal: 'Execute the fixture', model: 'fixture-model' };
      chat.mockResolvedValueOnce({ choices: [] });
      await runner.runTaskInProcess(taskId, config);
      expect(await runner.getTaskStatus(taskId)).toMatchObject({ status: 'failed', error: 'No response from LLM' });
      const replay = new CloudAgentRunner(testDir);
      await replay.runTaskInProcess(taskId, config);
      const result = await replay.getTaskStatus(taskId);
      expect(result).toMatchObject({ status: 'completed', result: expect.stringContaining('Task completed') });
      expect(result.error).toBeUndefined();
    });

    it('returns a failed child result with the original provider error', async () => {
      chat.mockRejectedValueOnce(new Error('fixture relay refused'));
      const result = await runner.runTaskInProcess('ctask_failure', { goal: 'Fail' });
      expect(result).toMatchObject({ status: 'failed', error: 'fixture relay refused' });
      expect(await runner.getTaskStatus('ctask_failure')).toEqual(result);
    });

    it('replays the persisted submission and refuses a second worker while it is running', async () => {
      chat.mockRejectedValueOnce(new Error('fixture relay refused'));
      const taskId = await runner.submitTask({ goal: 'Retry the same task', model: 'fixture-model' });
      expect(await runner.waitForTask(taskId)).toMatchObject({ status: 'failed', error: 'fixture relay refused' });

      let finish!: (value: typeof completedResponse) => void;
      chat.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const firstReplay = new CloudAgentRunner(testDir).resumeTask(taskId);
      await vi.waitFor(() => expect(finish).toBeDefined());
      try {
        await expect(new CloudAgentRunner(testDir).resumeTask(taskId)).rejects.toThrow('not in a resumable state');
      } finally {
        finish(completedResponse);
      }
      const replayed = await firstReplay;
      expect(replayed.status).toBe('completed');
      expect(replayed.error).toBeUndefined();
      expect(new CloudAgentRunner(testDir).loadTaskConfig(taskId)).toBeNull();
    });
    it('should return a task ID starting with ctask_', async () => {
      const taskId = await runner.submitTask({ goal: 'Write a test' });
      expect(taskId).toMatch(/^ctask_[a-z0-9]+_[a-f0-9]+$/);
    });

    it('should reject empty goal', async () => {
      await expect(runner.submitTask({ goal: '' })).rejects.toThrow('goal is required');
    });

    it('should reject whitespace-only goal', async () => {
      await expect(runner.submitTask({ goal: '   ' })).rejects.toThrow('goal is required');
    });

    it('should set initial status to pending', async () => {
      const taskId = await runner.submitTask({ goal: 'Analyze code' });
      const status = await runner.getTaskStatus(taskId);
      // Status will be 'pending' or 'running' depending on timing
      expect(['pending', 'running', 'completed']).toContain(status.status);
    });

    it('should persist task to disk', async () => {
      const taskId = await runner.submitTask({ goal: 'Persist test' });
      // Allow async execution to start
      await new Promise((r) => setTimeout(r, 50));

      const taskFile = path.join(testDir, `${taskId}.json`);
      expect(fs.existsSync(taskFile)).toBe(true);

      const persisted = JSON.parse(fs.readFileSync(taskFile, 'utf-8'));
      expect(persisted.id).toBe(taskId);
      expect(persisted.goal).toBe('Persist test');
    });

    it('should reject when max concurrent tasks reached', async () => {
      // Submit 5 tasks quickly (max concurrent)
      const promises = [];
      for (let i = 0; i < 5; i++) {
        promises.push(runner.submitTask({ goal: `Task ${i}` }));
      }
      await Promise.all(promises);

      // 6th should fail
      await expect(runner.submitTask({ goal: 'One too many' })).rejects.toThrow(
        'Maximum concurrent tasks'
      );
    });

    it('should store model in task result', async () => {
      const taskId = await runner.submitTask({
        goal: 'Test model',
        model: 'grok-3-mini',
      });
      const status = await runner.getTaskStatus(taskId);
      expect(status.model).toBe('grok-3-mini');
    });
  });

  // ────────────────────────────────────────────────────────────────
  // Status Tracking
  // ────────────────────────────────────────────────────────────────

  describe('getTaskStatus', () => {
    it('should throw for unknown task ID', async () => {
      await expect(runner.getTaskStatus('ctask_nonexistent')).rejects.toThrow('not found');
    });

    it('should return task goal', async () => {
      const taskId = await runner.submitTask({ goal: 'My specific goal' });
      const status = await runner.getTaskStatus(taskId);
      expect(status.goal).toBe('My specific goal');
    });

    it('should track tokens used after completion', async () => {
      const taskId = await runner.submitTask({ goal: 'Token tracking test' });

      // Wait for execution to complete
      await waitForCompletion(runner, taskId, 5000);

      const status = await runner.getTaskStatus(taskId);
      expect(status.tokensUsed).toBeDefined();
      if (status.status === 'completed') {
        expect(status.tokensUsed!.input).toBeGreaterThan(0);
        expect(status.tokensUsed!.output).toBeGreaterThan(0);
      }
    });

    it('should set completedAt when task finishes', async () => {
      const taskId = await runner.submitTask({ goal: 'Completion time test' });
      await waitForCompletion(runner, taskId, 5000);

      const status = await runner.getTaskStatus(taskId);
      if (status.status === 'completed' || status.status === 'failed') {
        expect(status.completedAt).toBeDefined();
        expect(status.completedAt).toBeInstanceOf(Date);
      }
    });
  });

  // ────────────────────────────────────────────────────────────────
  // Cancellation
  // ────────────────────────────────────────────────────────────────

  describe('cancelTask', () => {
    it('keeps a second runner’s cancellation when the provider rejects the in-flight request', async () => {
      let rejectRequest!: (error: Error) => void;
      chat.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject; }));
      const taskId = await runner.submitTask({ goal: 'Wait for the provider' });
      await vi.waitFor(() => expect(rejectRequest).toBeDefined());

      const other = new CloudAgentRunner(testDir);
      expect(await other.cancelTask(taskId)).toBe(true);
      const cancellation = await other.getTaskStatus(taskId);
      expect(cancellation.status).toBe('cancelled');
      rejectRequest(new Error('fixture relay disconnected'));

      const result = await runner.waitForTask(taskId);
      expect(result).toMatchObject({ status: 'cancelled', completedAt: cancellation.completedAt });
      expect(result.error).toBeUndefined();
      expect(await new CloudAgentRunner(testDir).getTaskStatus(taskId)).toEqual(result);
      expect(mockRunStore.endRun).toHaveBeenCalledWith('run_test123', 'cancelled');
    });

    it('should cancel a running task', async () => {
      const taskId = await runner.submitTask({ goal: 'Cancel me' });
      // Give it a moment to start
      await new Promise((r) => setTimeout(r, 20));

      const cancelled = await runner.cancelTask(taskId);
      // It might already be completed since our mock returns immediately
      if (cancelled) {
        const status = await runner.getTaskStatus(taskId);
        expect(status.status).toBe('cancelled');
      }
    });

    it('should return false for already completed task', async () => {
      const taskId = await runner.submitTask({ goal: 'Quick task' });
      await waitForCompletion(runner, taskId, 5000);

      const cancelled = await runner.cancelTask(taskId);
      expect(cancelled).toBe(false);
    });

    it('should throw for unknown task ID', async () => {
      await expect(runner.cancelTask('ctask_nonexistent')).rejects.toThrow('not found');
    });
  });

  // ────────────────────────────────────────────────────────────────
  // Listing
  // ────────────────────────────────────────────────────────────────

  describe('listTasks', () => {
    it('should return empty array when no tasks', async () => {
      const tasks = await runner.listTasks();
      expect(tasks).toEqual([]);
    });

    it('should return submitted tasks', async () => {
      await runner.submitTask({ goal: 'Task 1' });
      await runner.submitTask({ goal: 'Task 2' });

      const tasks = await runner.listTasks();
      expect(tasks.length).toBe(2);
    });

    it('should return most recent first', async () => {
      const id1 = await runner.submitTask({ goal: 'First task' });
      // Small delay to ensure different timestamps
      await new Promise((r) => setTimeout(r, 10));
      const id2 = await runner.submitTask({ goal: 'Second task' });

      const tasks = await runner.listTasks();
      expect(tasks[0].id).toBe(id2);
      expect(tasks[1].id).toBe(id1);
    });

    it('should respect limit parameter', async () => {
      await runner.submitTask({ goal: 'Task 1' });
      await runner.submitTask({ goal: 'Task 2' });
      await runner.submitTask({ goal: 'Task 3' });

      const tasks = await runner.listTasks(2);
      expect(tasks.length).toBe(2);
    });
  });

  // ────────────────────────────────────────────────────────────────
  // Deletion
  // ────────────────────────────────────────────────────────────────

  describe('deleteTask', () => {
    it('should delete a completed task', async () => {
      const taskId = await runner.submitTask({ goal: 'Delete me' });
      await waitForCompletion(runner, taskId, 5000);

      const deleted = await runner.deleteTask(taskId);
      expect(deleted).toBe(true);

      await expect(runner.getTaskStatus(taskId)).rejects.toThrow('not found');
    });

    it('should throw for unknown task ID', async () => {
      await expect(runner.deleteTask('ctask_nonexistent')).rejects.toThrow('not found');
    });

    it('should remove persisted file on delete', async () => {
      const taskId = await runner.submitTask({ goal: 'Delete file test' });
      await waitForCompletion(runner, taskId, 5000);

      const taskFile = path.join(testDir, `${taskId}.json`);
      expect(fs.existsSync(taskFile)).toBe(true);

      await runner.deleteTask(taskId);
      expect(fs.existsSync(taskFile)).toBe(false);
    });
  });

  // ────────────────────────────────────────────────────────────────
  // Timeout Handling
  // ────────────────────────────────────────────────────────────────

  describe('timeout', () => {
    it('should accept custom timeout in config', async () => {
      const taskId = await runner.submitTask({
        goal: 'Timeout test',
        timeout: 60000, // 1 minute
      });
      const status = await runner.getTaskStatus(taskId);
      expect(status.id).toBe(taskId);
    });
  });

  // ────────────────────────────────────────────────────────────────
  // Progress Events
  // ────────────────────────────────────────────────────────────────

  describe('progress events', () => {
    it('should track progress events', async () => {
      const taskId = await runner.submitTask({ goal: 'Progress test' });
      await waitForCompletion(runner, taskId, 5000);

      const events = runner.getProgressEvents(taskId);
      expect(events.length).toBeGreaterThan(0);
      expect(events[0].taskId).toBe(taskId);
    });

    it('should return empty array for unknown task', () => {
      const events = runner.getProgressEvents('ctask_nonexistent');
      expect(events).toEqual([]);
    });

    it('should support afterIndex parameter', async () => {
      const taskId = await runner.submitTask({ goal: 'Offset test' });
      await waitForCompletion(runner, taskId, 5000);

      const allEvents = runner.getProgressEvents(taskId);
      const laterEvents = runner.getProgressEvents(taskId, 1);
      expect(laterEvents.length).toBe(allEvents.length - 1);
    });

    it('should emit events via EventEmitter', async () => {
      const events: unknown[] = [];
      runner.on('progress', (event) => events.push(event));

      const taskId = await runner.submitTask({ goal: 'Emitter test' });
      await waitForCompletion(runner, taskId, 5000);

      expect(events.length).toBeGreaterThan(0);
    });
  });

  // ────────────────────────────────────────────────────────────────
  // Persistence / Recovery
  // ────────────────────────────────────────────────────────────────

  describe('persistence', () => {
    it('should load persisted tasks on construction', async () => {
      const taskId = await runner.submitTask({ goal: 'Persist recovery test' });
      await waitForCompletion(runner, taskId, 5000);

      // Create a new runner with the same directory
      const runner2 = new CloudAgentRunner(testDir);
      const tasks = await runner2.listTasks();
      expect(tasks.length).toBeGreaterThanOrEqual(1);
      expect(tasks.some((t) => t.id === taskId)).toBe(true);
    });

    it('should mark previously running tasks as failed on restart', () => {
      // Write a "running" task to disk
      const fakeTask = {
        id: 'ctask_fake123',
        status: 'running',
        goal: 'I was running when process died',
        startedAt: new Date().toISOString(),
        tokensUsed: { input: 0, output: 0 },
      };
      fs.writeFileSync(
        path.join(testDir, 'ctask_fake123.json'),
        JSON.stringify(fakeTask),
      );

      // Create a new runner — it should mark the task as failed
      const runner2 = new CloudAgentRunner(testDir);
      const tasks = Array.from((runner2 as unknown as { tasks: Map<string, { status: string }> }).tasks.values());
      const recovered = tasks.find((t) => t.status === 'failed');
      expect(recovered).toBeDefined();
    });
  });

  // ────────────────────────────────────────────────────────────────
  // RunStore Integration
  // ────────────────────────────────────────────────────────────────

  describe('RunStore integration', () => {
    it('should start a run in RunStore on task execution', async () => {
      const taskId = await runner.submitTask({ goal: 'RunStore test' });
      await waitForCompletion(runner, taskId, 5000);

      expect(mockRunStore.startRun).toHaveBeenCalledWith(
        'RunStore test',
        expect.objectContaining({ tags: ['cloud-task'] }),
      );
    });

    it('should end the run when task completes', async () => {
      const taskId = await runner.submitTask({ goal: 'End run test' });
      await waitForCompletion(runner, taskId, 5000);

      expect(mockRunStore.endRun).toHaveBeenCalledWith(
        'run_test123',
        expect.stringMatching(/completed|failed|cancelled/),
      );
    });

    it('should store runId on task result', async () => {
      const taskId = await runner.submitTask({ goal: 'RunId store test' });
      await waitForCompletion(runner, taskId, 5000);

      const status = await runner.getTaskStatus(taskId);
      expect(status.runId).toBe('run_test123');
    });
  });

  // ────────────────────────────────────────────────────────────────
  // Task Logs
  // ────────────────────────────────────────────────────────────────

  describe('getTaskLogs', () => {
    it('should throw for unknown task', () => {
      expect(() => runner.getTaskLogs('ctask_nonexistent')).toThrow('not found');
    });

    it('should return logs for completed task', async () => {
      const taskId = await runner.submitTask({ goal: 'Logs test' });
      await waitForCompletion(runner, taskId, 5000);

      const logs = runner.getTaskLogs(taskId);
      expect(typeof logs).toBe('string');
    });
  });
});

// ──────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────

async function waitForCompletion(
  runner: CloudAgentRunner,
  taskId: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await runner.getTaskStatus(taskId);
    if (['completed', 'failed', 'cancelled'].includes(status.status)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}
