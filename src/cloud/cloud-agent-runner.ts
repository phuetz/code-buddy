/**
 * Cloud Agent Runner — Headless background agent task execution
 *
 * Accepts task descriptions (goal, context files, environment) and runs
 * the agent loop in headless mode (no Ink UI). Streams results via SSE
 * or polling. Saves results to disk (.codebuddy/runs/).
 *
 * Closes the gap with Cursor Background Agents, Codex CLI, and Native Engine.
 */

import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { EventEmitter } from 'events';
import { setTimeout as delay } from 'node:timers/promises';
import { logger } from '../utils/logger.js';
import { RunStore } from '../observability/run-store.js';
import { shouldIsolateCloudTask, runCloudTaskSubprocess } from './cloud-task-subprocess.js';
import { hasCloudTaskEnvironment, resolveCloudContextFile } from './cloud-task-inputs.js';
import { writeJsonAtomicSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';

// ──────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────

export interface CloudTaskConfig {
  goal: string;
  model?: string;
  maxToolRounds?: number;
  contextFiles?: string[];
  environment?: Record<string, string>;
  timeout?: number; // ms, default 10 minutes
  notifyOnComplete?: string; // webhook URL
}

export type CloudTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface CloudTaskResult {
  id: string;
  status: CloudTaskStatus;
  goal: string;
  model?: string;
  startedAt: Date;
  completedAt?: Date;
  result?: string;
  error?: string;
  filesChanged?: string[];
  tokensUsed?: { input: number; output: number };
  cost?: number;
  toolCalls?: number;
  runId?: string;
}

export interface CloudTaskProgressEvent {
  taskId: string;
  type: 'status_change' | 'tool_call' | 'tool_result' | 'progress' | 'error' | 'completed';
  timestamp: number;
  data: Record<string, unknown>;
}

// ──────────────────────────────────────────────────────────────────
// Constants
// ──────────────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CONCURRENT_TASKS = 5;
const MAX_TOOL_ROUNDS_DEFAULT = 50;
const TASKS_DIR_NAME = 'cloud-tasks';
const TASK_ID_PATTERN = /^ctask_[a-z0-9_]+$/i;

/** Probe liveness without sending a signal. Only task records carry worker PIDs. */
function isLiveWorker(pid: number | undefined): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ──────────────────────────────────────────────────────────────────
// CloudAgentRunner
// ──────────────────────────────────────────────────────────────────

export class CloudAgentRunner extends EventEmitter {
  private tasks: Map<string, CloudTaskResult> = new Map();
  private executions = new Map<string, Promise<void>>();
  private abortControllers: Map<string, AbortController> = new Map();
  private timeoutTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private progressEvents: Map<string, CloudTaskProgressEvent[]> = new Map();
  private tasksDir: string;
  private runStore: RunStore;

  constructor(tasksDir?: string) {
    super();
    this.tasksDir = tasksDir || path.join(os.homedir(), '.codebuddy', TASKS_DIR_NAME);
    this.ensureDir(this.tasksDir);
    this.runStore = RunStore.getInstance();
    this.loadPersistedTasks();
  }

  // ────────────────────────────────────────────────────────────────
  // Public API
  // ────────────────────────────────────────────────────────────────

  /**
   * Submit a new background task. Returns the task ID immediately.
   */
  async submitTask(config: CloudTaskConfig): Promise<string> {
    // Validate
    if (!config.goal || typeof config.goal !== 'string' || config.goal.trim().length === 0) {
      throw new Error('Task goal is required and must be a non-empty string');
    }
    if (hasCloudTaskEnvironment(config.environment)) {
      throw new Error('Cloud task environment is not supported');
    }

    // Check concurrent task limit
    const runningCount = Array.from(this.tasks.values()).filter(
      (t) => t.status === 'running' || t.status === 'pending'
    ).length;
    if (runningCount >= MAX_CONCURRENT_TASKS) {
      throw new Error(`Maximum concurrent tasks (${MAX_CONCURRENT_TASKS}) reached. Cancel or wait for existing tasks.`);
    }

    const taskId = this.generateTaskId();
    const now = new Date();

    const task: CloudTaskResult = {
      id: taskId,
      status: 'pending',
      goal: config.goal,
      model: config.model,
      startedAt: now,
      tokensUsed: { input: 0, output: 0 },
      cost: 0,
      toolCalls: 0,
    };

    this.persistTaskConfig(taskId, config);
    this.tasks.set(taskId, task);
    this.progressEvents.set(taskId, []);
    this.persistTask(task, shouldIsolateCloudTask() ? process.pid : undefined);
    this.startTask(taskId, config);

    return taskId;
  }

  private startTask(taskId: string, config: CloudTaskConfig): void {
    const execution = shouldIsolateCloudTask()
      ? runCloudTaskSubprocess({ taskId, tasksDir: this.tasksDir })
        .then(async (result) => {
          this.reloadPersistedTask(taskId);
          if (result.exitCode !== 0) {
            await this.failTaskIfUnfinished(taskId, `Task subprocess exited with code ${result.exitCode ?? 'null'}`);
          }
        })
      : this.runTaskInProcess(taskId, config).then(() => {});
    this.executions.set(taskId, execution.catch((err: unknown) => {
      logger.error(`Cloud task ${taskId} execution error`, { error: String(err) });
      return this.failTaskIfUnfinished(taskId, err instanceof Error ? err.message : String(err));
    }).finally(() => { this.executions.delete(taskId); }));
  }

  async waitForTask(taskId: string): Promise<CloudTaskResult> {
    await this.executions.get(taskId);
    return this.getTaskStatus(taskId);
  }

  async resumeTask(taskId: string): Promise<CloudTaskResult> {
    const task = await this.getTaskStatus(taskId);
    if (task.status !== 'failed' || this.executions.has(taskId)) {
      throw new Error(`Task '${taskId}' is not in a resumable state`);
    }
    const config = this.loadTaskConfig(taskId);
    if (!config) throw new Error(`No persisted config for cloud task '${taskId}'`);
    this.startTask(taskId, config);
    return this.waitForTask(taskId);
  }

  /**
   * Run a previously-submitted task to completion IN this process. Used by the
   * `cloud-run-task` child entry; bypasses the subprocess branch.
   */
  async runTaskInProcess(taskId: string, config: CloudTaskConfig): Promise<CloudTaskResult> {
    if (!TASK_ID_PATTERN.test(taskId)) throw new Error('Invalid cloud task ID');
    if (this.abortControllers.has(taskId)) throw new Error(`Task '${taskId}' is already running`);
    const existing = this.tasks.get(taskId);
    if (existing?.status === 'completed' || existing?.status === 'cancelled') return { ...existing };
    if (!this.tasks.has(taskId)) {
      // The child loaded the persisted pending task in its constructor; if not,
      // synthesize a minimal record so executeTask has something to update.
      this.tasks.set(taskId, {
        id: taskId,
        status: 'pending',
        goal: config.goal,
        model: config.model,
        startedAt: new Date(),
        tokensUsed: { input: 0, output: 0 },
        cost: 0,
        toolCalls: 0,
      });
      this.progressEvents.set(taskId, []);
    }
    await this.executeTask(taskId, config);
    const result = await this.getTaskStatus(taskId);
    if (result.status !== 'failed') this.removeTaskConfig(taskId);
    return result;
  }

  /** Persist the task config so an isolated child can load and run it. */
  private persistTaskConfig(taskId: string, config: CloudTaskConfig): void {
    writeJsonAtomicSync(path.join(this.tasksDir, `${taskId}.config`), config, { mode: 0o600 });
  }

  private removeTaskConfig(taskId: string): void {
    try { fs.unlinkSync(path.join(this.tasksDir, `${taskId}.config`)); } catch { /* best effort */ }
  }

  /** Load a persisted task config (used by the `cloud-run-task` child). */
  loadTaskConfig(taskId: string): CloudTaskConfig | null {
    if (!TASK_ID_PATTERN.test(taskId)) return null;
    try {
      const raw = fs.readFileSync(path.join(this.tasksDir, `${taskId}.config`), 'utf-8');
      return JSON.parse(raw) as CloudTaskConfig;
    } catch {
      return null;
    }
  }

  /** Reload a single task's status from disk into the in-memory map. */
  private reloadPersistedTask(taskId: string): void {
    const record = this.readPersistedTask(taskId);
    if (record) this.tasks.set(taskId, record.task);
  }

  private readPersistedTask(taskId: string): { task: CloudTaskResult; workerPid?: number } | undefined {
    if (!TASK_ID_PATTERN.test(taskId)) return undefined;
    try {
      const raw = fs.readFileSync(path.join(this.tasksDir, `${taskId}.json`), 'utf-8');
      const { workerPid, ...data } = JSON.parse(raw);
      const task: CloudTaskResult = {
        ...data,
        startedAt: new Date(data.startedAt),
        completedAt: data.completedAt ? new Date(data.completedAt) : undefined,
      };
      if (task.id !== taskId || !Number.isFinite(task.startedAt.getTime())) return undefined;
      return { task, workerPid };
    } catch {
      // Ignore; the in-memory record stays as-is.
      return undefined;
    }
  }

  /** Mark a task failed if it is still pending/running (subprocess fault path). */
  private async failTaskIfUnfinished(taskId: string, error: string): Promise<void> {
    await this.updateTaskFile(taskId, () => {
      const record = this.readPersistedTask(taskId);
      const task = record?.task ?? this.tasks.get(taskId);
      if (!task) return;
      this.tasks.set(taskId, task);
      if (task.status === 'running' && isLiveWorker(record?.workerPid)) return;
      if (task.status !== 'pending' && task.status !== 'running') return;
      task.status = 'failed';
      task.error = error;
      task.completedAt = new Date();
      this.persistTask(task);
      this.emitProgress(taskId, 'error', { error });
    });
  }

  /**
   * Get the current status and result of a task.
   */
  async getTaskStatus(taskId: string): Promise<CloudTaskResult> {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Task '${taskId}' not found`);
    }
    return { ...task };
  }

  /**
   * Cancel a running or pending task.
   */
  async cancelTask(taskId: string): Promise<boolean> {
    if (!TASK_ID_PATTERN.test(taskId)) throw new Error(`Task '${taskId}' not found`);

    const cancelled = await this.updateTaskFile(taskId, () => {
      const persisted = this.readPersistedTask(taskId)?.task;
      const controller = this.abortControllers.get(taskId);
      const task = (controller ? this.tasks.get(taskId) : persisted) ?? this.tasks.get(taskId);
      if (!task) throw new Error(`Task '${taskId}' not found`);
      this.tasks.set(taskId, task);
      const status = persisted?.status ?? task.status;
      if (status !== 'running' && status !== 'pending') return false;
      const completedAt = new Date();
      this.persistTask({ ...task, status: 'cancelled', completedAt }, undefined, true);
      task.status = 'cancelled';
      task.completedAt = completedAt;
      controller?.abort();
      clearTimeout(this.timeoutTimers.get(taskId));
      this.timeoutTimers.delete(taskId);
      return true;
    });
    if (!cancelled) return false;

    this.emitProgress(taskId, 'status_change', { status: 'cancelled' });

    logger.info(`Cloud task ${taskId} cancelled`);
    return true;
  }

  /**
   * List all tasks, most recent first.
   */
  async listTasks(limit = 50): Promise<CloudTaskResult[]> {
    return Array.from(this.tasks.values())
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
      .slice(0, limit)
      .map((t) => ({ ...t }));
  }

  /**
   * Delete a task record (only if not running).
   */
  async deleteTask(taskId: string): Promise<boolean> {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Task '${taskId}' not found`);
    }

    if (task.status === 'running' || task.status === 'pending') {
      throw new Error('Cannot delete a running or pending task. Cancel it first.');
    }

    this.tasks.delete(taskId);
    this.progressEvents.delete(taskId);
    this.abortControllers.delete(taskId);
    this.removeTaskConfig(taskId);

    // Remove persisted file
    const taskFile = path.join(this.tasksDir, `${taskId}.json`);
    try {
      if (fs.existsSync(taskFile)) {
        fs.unlinkSync(taskFile);
      }
    } catch {
      // Ignore
    }

    return true;
  }

  /**
   * Get progress events for a task (for SSE streaming).
   */
  getProgressEvents(taskId: string, afterIndex = 0): CloudTaskProgressEvent[] {
    const events = this.progressEvents.get(taskId);
    if (!events) return [];
    return events.slice(afterIndex);
  }

  /**
   * Get the logs for a task from the RunStore.
   */
  getTaskLogs(taskId: string): string {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Task '${taskId}' not found`);
    }

    if (!task.runId) {
      return 'No run data available for this task.';
    }

    const events = this.runStore.getEvents(task.runId);
    if (events.length === 0) {
      return 'No events recorded for this run.';
    }

    return events
      .map((e) => {
        const ts = new Date(e.ts).toISOString();
        const dataStr = JSON.stringify(e.data);
        const truncated = dataStr.length > 200 ? dataStr.slice(0, 200) + '...' : dataStr;
        return `[${ts}] ${e.type}: ${truncated}`;
      })
      .join('\n');
  }

  // ────────────────────────────────────────────────────────────────
  // Task Execution
  // ────────────────────────────────────────────────────────────────

  private async executeTask(taskId: string, config: CloudTaskConfig): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) return;

    // Claim the persisted task before starting any tools. A crashed worker's
    // record is resumable, while concurrent CLI instances cannot both claim it.
    const claimed = withFileLockSync(path.join(this.tasksDir, `${taskId}.json`), () => {
      const record = this.readPersistedTask(taskId);
      if (record?.task.status !== 'pending' && isLiveWorker(record?.workerPid)) {
        throw new Error(`Task '${taskId}' is already running`);
      }
      if (record?.task.status === 'completed' || record?.task.status === 'cancelled') {
        this.tasks.set(taskId, record.task);
        return false;
      }
      task.status = 'running';
      task.startedAt = new Date();
      delete task.completedAt;
      delete task.error;
      delete task.result;
      delete task.filesChanged;
      task.tokensUsed = { input: 0, output: 0 };
      task.toolCalls = 0;
      this.persistTask(task, process.pid, true);
      return true;
    }, `Task '${taskId}' is being claimed`);
    if (!claimed) return;

    const abortController = new AbortController();
    this.abortControllers.set(taskId, abortController);

    // Set timeout
    const timeoutMs = config.timeout ?? DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      void this.updateTaskFile(taskId, () => {
        if (this.applyPersistedCancellation(task) || task.status !== 'running') return;
        logger.warn(`Cloud task ${taskId} timed out after ${timeoutMs}ms`);
        abortController.abort();
        task.status = 'failed';
        task.error = `Task timed out after ${Math.round(timeoutMs / 1000)}s`;
        task.completedAt = new Date();
        this.persistTask(task, process.pid);
        this.emitProgress(taskId, 'error', { error: task.error });
      }).catch((error: unknown) => {
        logger.warn(`Cloud task ${taskId} could not persist its timeout`, { error: String(error) });
      });
    }, timeoutMs);
    this.timeoutTimers.set(taskId, timer);

    this.emitProgress(taskId, 'status_change', { status: 'running' });

    try {
      const runId = this.runStore.startRun(config.goal, {
        tags: ['cloud-task'],
        sessionId: taskId,
      });
      task.runId = runId;

      // Check abort before heavy imports
      if (abortController.signal.aborted) {
        throw new Error('Task was cancelled');
      }

      // Lazy-load the agent infrastructure
      const { CodeBuddyClient } = await import('../codebuddy/client.js');
      const { resolveCommandProvider } = await import('../commands/llm-provider-resolution.js');
      const { getAllCodeBuddyTools } = await import('../codebuddy/tools.js');
      const { getSystemPromptForMode } = await import('../prompts/system-base.js');

      // Build system prompt
      const systemPrompt = getSystemPromptForMode('code');

      // Read context files
      let contextContent = '';
      if (config.contextFiles && config.contextFiles.length > 0) {
        for (const filePath of config.contextFiles) {
          try {
            // Same confinement as the HTTP route (workspace root, no credential file).
            const verdict = resolveCloudContextFile(filePath);
            if (!verdict.ok) {
              logger.warn(`Cloud task context file refused (${verdict.reason}): ${String(filePath)}`);
              continue;
            }
            const absPath = verdict.path;
            if (fs.existsSync(absPath)) {
              const content = fs.readFileSync(absPath, 'utf-8');
              const truncated = content.length > 50000 ? content.slice(0, 50000) + '\n... (truncated)' : content;
              contextContent += `\n\n--- ${filePath} ---\n${truncated}`;
            }
          } catch {
            // Skip unreadable files
          }
        }
      }

      // Build messages
      const userMessage = contextContent
        ? `${config.goal}\n\n<context_files>${contextContent}\n</context_files>`
        : config.goal;

      const messages: Array<Record<string, unknown>> = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ];

      // Get tool definitions
      const tools = await getAllCodeBuddyTools();

      // Create client
      const provider = resolveCommandProvider({ explicitModel: config.model });
      if (!provider) throw new Error('No provider configured: run buddy onboard');
      const model = provider.model;
      task.model = model;
      const client = new CodeBuddyClient(provider.apiKey, model, provider.baseURL);
      const maxRounds = config.maxToolRounds ?? MAX_TOOL_ROUNDS_DEFAULT;

      // `environment` is never written into the server's process.env (audit
      // 2026-10-21, finding 2): it would outlive the task and reroute the
      // provider or replace JWT_SECRET for every later request.
      if (hasCloudTaskEnvironment(config.environment)) {
        throw new Error('Cloud task environment is not supported');
      }

      // Agent loop — simplified headless version
      let round = 0;
      const filesChanged = new Set<string>();

      while (round < maxRounds) {
        if (abortController.signal.aborted) {
          throw new Error('Task was cancelled');
        }

        round++;
        this.runStore.emit(runId, {
          type: 'step_start',
          data: { round, maxRounds },
        });

        this.emitProgress(taskId, 'progress', {
          round,
          maxRounds,
          message: `Round ${round}/${maxRounds}`,
        });

        // Call the LLM
        const response = await client.chat(
          messages as unknown as import('../codebuddy/client.js').CodeBuddyMessage[],
          tools,
          { model },
        );

        if (this.applyPersistedCancellation(task)) return;
        if (abortController.signal.aborted) return;

        const choice = response?.choices?.[0];
        if (!choice) {
          throw new Error('No response from LLM');
        }
        if (response.truncated || choice.finish_reason === 'length') throw new Error('Truncated response from LLM');

        // Track tokens
        if (response.usage) {
          task.tokensUsed = {
            input: (task.tokensUsed?.input || 0) + (response.usage.prompt_tokens || 0),
            output: (task.tokensUsed?.output || 0) + (response.usage.completion_tokens || 0),
          };
        }

        const assistantMsg = choice.message;
        messages.push(assistantMsg as Record<string, unknown>);

        // If no tool calls, we're done
        if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) {
          if (!assistantMsg.content?.trim()) throw new Error('Empty response from LLM');
          task.result = assistantMsg.content;
          break;
        }

        // Execute tool calls
        for (const toolCall of assistantMsg.tool_calls) {
          if (abortController.signal.aborted) {
            throw new Error('Task was cancelled');
          }

          const toolName = toolCall.function?.name;
          const toolArgs = toolCall.function?.arguments;
          task.toolCalls = (task.toolCalls || 0) + 1;

          this.runStore.emit(runId, {
            type: 'tool_call',
            data: { name: toolName, round },
          });

          this.emitProgress(taskId, 'tool_call', {
            name: toolName,
            round,
          });

          let toolResult: string;
          try {
            // Lazy-load tool execution
            const { executeToolHeadless } = await import('./headless-tool-executor.js');
            const result = await executeToolHeadless(toolName, toolArgs, abortController.signal);
            toolResult = result.output || result.error || 'Done';

            // Track file changes
            if (result.filesChanged) {
              for (const f of result.filesChanged) {
                filesChanged.add(f);
              }
            }
          } catch (toolErr) {
            toolResult = `Error: ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`;
          }

          this.runStore.emit(runId, {
            type: 'tool_result',
            data: { name: toolName, truncated: toolResult.slice(0, 500) },
          });

          this.emitProgress(taskId, 'tool_result', {
            name: toolName,
            success: !toolResult.startsWith('Error:'),
          });

          messages.push({
            role: 'tool',
            content: toolResult,
            tool_call_id: toolCall.id,
          });
        }
      }

      // Success
      if (task.status === 'running') {
        if (task.result === undefined) throw new Error(`Task exceeded ${maxRounds} model rounds`);
        task.status = 'completed';
        task.completedAt = new Date();
        task.filesChanged = Array.from(filesChanged);
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const currentStatus = task.status as string;
      if (currentStatus === 'running' || currentStatus === 'pending') {
        task.status = abortController.signal.aborted ? 'cancelled' : 'failed';
        task.error = errorMsg;
        task.completedAt = new Date();
      }
    } finally {
      // Cleanup
      clearTimeout(this.timeoutTimers.get(taskId));
      this.timeoutTimers.delete(taskId);
      this.abortControllers.delete(taskId);

      await this.updateTaskFile(taskId, () => {
        this.applyPersistedCancellation(task);
        this.persistTask(task);
      });
      if (task.status === 'failed') {
        logger.error(`Cloud task ${taskId} failed`, { error: task.error });
      }

      // End the run
      if (task.runId) {
        const runStatus = task.status === 'completed' ? 'completed'
          : task.status === 'cancelled' ? 'cancelled' : 'failed';
        this.runStore.endRun(task.runId, runStatus);
      }

      this.emitProgress(taskId, 'completed', {
        status: task.status,
        result: task.result?.slice(0, 1000),
        error: task.error,
        filesChanged: task.filesChanged,
      });

      // Fire webhook if configured
      if (config.notifyOnComplete) {
        this.fireWebhook(config.notifyOnComplete, task).catch((err) => {
          logger.debug('Cloud task webhook failed', { error: String(err) });
        });
      }

      logger.info(`Cloud task ${taskId} finished with status: ${task.status}`);
    }
  }

  // ────────────────────────────────────────────────────────────────
  // Helpers
  // ────────────────────────────────────────────────────────────────

  private generateTaskId(): string {
    return `ctask_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
  }

  private async updateTaskFile<T>(taskId: string, update: () => T): Promise<T> {
    const file = path.join(this.tasksDir, `${taskId}.json`);
    const busy = `Task '${taskId}' state is locked`;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return withFileLockSync(file, update, busy);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== busy || attempt >= 10) throw error;
        await delay(10);
      }
    }
  }

  private applyPersistedCancellation(task: CloudTaskResult): boolean {
    const persisted = this.readPersistedTask(task.id)?.task;
    if (persisted?.status !== 'cancelled') return false;
    task.status = 'cancelled';
    task.completedAt = persisted.completedAt;
    delete task.error;
    delete task.result;
    delete task.filesChanged;
    return true;
  }

  private emitProgress(taskId: string, type: CloudTaskProgressEvent['type'], data: Record<string, unknown>): void {
    const event: CloudTaskProgressEvent = {
      taskId,
      type,
      timestamp: Date.now(),
      data,
    };

    const events = this.progressEvents.get(taskId);
    if (events) {
      events.push(event);
      // Keep max 500 events per task
      if (events.length > 500) {
        events.splice(0, events.length - 500);
      }
    }

    this.emit('progress', event);
  }

  private persistTask(task: CloudTaskResult, workerPid?: number, strict = false): void {
    try {
      const taskFile = path.join(this.tasksDir, `${task.id}.json`);
      const serializable = {
        ...task,
        workerPid,
        startedAt: task.startedAt.toISOString(),
        completedAt: task.completedAt?.toISOString(),
      };
      writeJsonAtomicSync(taskFile, serializable, { mode: 0o600 });
    } catch {
      if (strict) throw new Error(`Cannot persist task '${task.id}'`);
      // Other updates retain the in-memory result if the store is unavailable.
    }
  }

  private loadPersistedTasks(): void {
    try {
      if (!fs.existsSync(this.tasksDir)) return;

      const files = fs.readdirSync(this.tasksDir).filter((f) => f.endsWith('.json'));
      for (const file of files) {
        try {
          const record = this.readPersistedTask(file.slice(0, -5));
          if (!record) continue;
          const { task, workerPid } = record;

          // Mark any previously-running tasks as failed (they didn't complete cleanly)
          if ((task.status === 'running' || task.status === 'pending') && !isLiveWorker(workerPid)) {
            task.status = 'failed';
            task.error = 'Task interrupted by process restart';
            task.completedAt = new Date();
          }

          this.tasks.set(task.id, task);
        } catch {
          // Skip malformed task files
        }
      }
    } catch {
      // Ignore
    }
  }

  private async fireWebhook(url: string, task: CloudTaskResult): Promise<void> {
    try {
      // Validate URL
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        return;
      }

      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'cloud_task_completed',
          taskId: task.id,
          status: task.status,
          goal: task.goal,
          result: task.result?.slice(0, 2000),
          error: task.error,
          filesChanged: task.filesChanged,
          tokensUsed: task.tokensUsed,
          completedAt: task.completedAt?.toISOString(),
        }),
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      // Webhook fire-and-forget
    }
  }

  private ensureDir(dir: string): void {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}

// ──────────────────────────────────────────────────────────────────
// Singleton
// ──────────────────────────────────────────────────────────────────

let _instance: CloudAgentRunner | null = null;

export function getCloudAgentRunner(): CloudAgentRunner {
  if (!_instance) {
    _instance = new CloudAgentRunner();
  }
  return _instance;
}

export function resetCloudAgentRunner(): void {
  _instance = null;
}
