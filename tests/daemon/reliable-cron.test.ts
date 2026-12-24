/**
 * CODEBUDDY_CRON_RELIABLE — reliable cron (docs/cron-fiable.md).
 *
 * Covers: env parsing, no fake success without executor, real executor on the
 * manual entry points, explicit failure without provider, enforced job timeout
 * (agent aborted), and overdue `every` jobs that keep their period after a
 * restart. Each case also checks the legacy behaviour when the variable is unset.
 */
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

const agentMock = vi.hoisted(() => ({
  abortCurrentOperation: vi.fn(),
  releaseInstanceResources: vi.fn(),
  dispose: vi.fn(),
  constructed: [] as unknown[][],
  /** Assistant entries of the turn; null = the turn never ends (hung agent). */
  reply: null as Array<{ type: string; content: string; turnError?: string }> | null,
  turns: 0,
  /** Delay of the bound session load, longer than the job timeout when set. */
  sessionLoadMs: 0,
  /** Ends the hung turn, as a real agent does once aborted. */
  onAbort: null as (() => void) | null,
}));

vi.mock('../../src/agent/codebuddy-agent.js', () => ({
  CodeBuddyAgent: class {
    constructor(...args: unknown[]) {
      agentMock.constructed.push(args);
    }
    // reply === null: never resolves, only the bridge timeout can end the job.
    processUserMessage(): Promise<Array<{ type: string; content: string }>> {
      agentMock.turns += 1;
      if (agentMock.reply === null) {
        return new Promise(resolve => { agentMock.onAbort = () => resolve([{ type: 'assistant', content: '[Operation cancelled by user]' }]); });
      }
      return Promise.resolve(agentMock.reply);
    }
    async loadSession(): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, agentMock.sessionLoadMs));
    }
    abortCurrentOperation(): void {
      agentMock.abortCurrentOperation();
      agentMock.onAbort?.();
    }
    releaseInstanceResources(): void {
      agentMock.releaseInstanceResources();
    }
    dispose(): void {
      agentMock.dispose();
    }
  },
}));

import '../../src/daemon/register-cron-agent.js';
import { CronScheduler, isReliableCronEnv, resetCronScheduler } from '../../src/scheduler/cron-scheduler.js';
import { CronAgentBridge } from '../../src/daemon/cron-agent-bridge.js';
import { attachReliableCronExecutor, attachReliableCronExecutorIfEnabled } from '../../src/daemon/reliable-cron.js';

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Script command that appends one line to `file` (node, allowlisted, no shell). */
function appendLineCommand(file: string) {
  return {
    executable: 'node',
    args: ['-e', `require('fs').appendFileSync(${JSON.stringify(file)}, 'run\\n'); console.log('canari-ok')`],
    timeoutMs: 20_000,
  };
}

function countLines(file: string): number {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
}

describe('CODEBUDDY_CRON_RELIABLE', () => {
  let tmpDir: string;
  let config: { persistPath: string; historyPath: string };

  beforeEach(() => {
    tmpDir = makeTmpDir('reliable-cron-test-');
    config = { persistPath: path.join(tmpDir, 'jobs.json'), historyPath: path.join(tmpDir, 'runs') };
    agentMock.abortCurrentOperation.mockClear();
    agentMock.releaseInstanceResources.mockClear();
    agentMock.dispose.mockClear();
    agentMock.constructed.length = 0;
    agentMock.reply = null;
    agentMock.turns = 0;
    agentMock.sessionLoadMs = 0;
    agentMock.onAbort = null;
    vi.stubEnv('CODEBUDDY_CRON_RELIABLE', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await removeTmpDirAsync(tmpDir);
  });

  it('parses the variable (true/1 only)', () => {
    expect(isReliableCronEnv({})).toBe(false);
    expect(isReliableCronEnv({ CODEBUDDY_CRON_RELIABLE: 'true' })).toBe(true);
    expect(isReliableCronEnv({ CODEBUDDY_CRON_RELIABLE: ' TRUE ' })).toBe(true);
    expect(isReliableCronEnv({ CODEBUDDY_CRON_RELIABLE: '1' })).toBe(true);
    expect(isReliableCronEnv({ CODEBUDDY_CRON_RELIABLE: 'false' })).toBe(false);
    expect(isReliableCronEnv({ CODEBUDDY_CRON_RELIABLE: 'yes' })).toBe(false);
  });

  describe('run without executor', () => {
    it('legacy (unset): records the historical fake success', async () => {
      const scheduler = new CronScheduler(config);
      const job = await scheduler.addJob({
        name: 'legacy', type: 'at', schedule: { at: '2035-01-01T00:00:00Z' },
        task: { type: 'message', message: 'bonjour' },
      });
      const run = await scheduler.runJobNow(job.id);
      expect(run?.status).toBe('success');
      expect(run?.result).toEqual({ executed: true, task: job.task });
    });

    it('reliable: fails explicitly instead of reporting success', async () => {
      vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
      const scheduler = new CronScheduler(config);
      const job = await scheduler.addJob({
        name: 'reliable', type: 'at', schedule: { at: '2035-01-01T00:00:00Z' },
        task: { type: 'message', message: 'bonjour' },
      });
      const run = await scheduler.runJobNow(job.id);
      expect(run?.status).toBe('error');
      expect(run?.error).toMatch(/No task executor attached/);
    });
  });

  describe('attachReliableCronExecutor', () => {
    it('runs a provider-free script job for real, without resolving a provider', async () => {
      const witness = path.join(tmpDir, 'witness.txt');
      const resolveProvider = vi.fn(() => null);
      const scheduler = new CronScheduler(config);
      expect(await attachReliableCronExecutor(scheduler, { resolveProvider, bridge: { notepadDir: path.join(tmpDir, 'notepads') } })).toBe(true);
      const job = await scheduler.addJob({
        name: 'script', type: 'at', schedule: { at: '2035-01-01T00:00:00Z' },
        task: { type: 'script', command: appendLineCommand(witness) },
      });
      const run = await scheduler.runJobNow(job.id);
      expect(run?.status, run?.error).toBe('success');
      expect(countLines(witness)).toBe(1);
      expect(resolveProvider).not.toHaveBeenCalled();
    });

    it('fails an LLM job explicitly when no provider is configured', async () => {
      const scheduler = new CronScheduler(config);
      await attachReliableCronExecutor(scheduler, { resolveProvider: () => null, bridge: { notepadDir: path.join(tmpDir, 'notepads') } });
      const job = await scheduler.addJob({
        name: 'llm', type: 'at', schedule: { at: '2035-01-01T00:00:00Z' },
        task: { type: 'message', message: 'bonjour' },
      });
      const run = await scheduler.runJobNow(job.id);
      expect(run?.status).toBe('error');
      expect(run?.error).toMatch(/No LLM provider configured for cron job "llm"/);
      expect(agentMock.constructed).toHaveLength(0);
    });

    it('keeps an executor that is already attached', async () => {
      const scheduler = new CronScheduler(config);
      const existing = vi.fn(async () => 'existing');
      scheduler.setTaskExecutor(existing);
      expect(await attachReliableCronExecutor(scheduler, { resolveProvider: () => null })).toBe(false);
      const job = await scheduler.addJob({
        name: 'kept', type: 'at', schedule: { at: '2035-01-01T00:00:00Z' },
        task: { type: 'message', message: 'bonjour' },
      });
      await scheduler.runJobNow(job.id);
      expect(existing).toHaveBeenCalledTimes(1);
    });

    it('IfEnabled is a no-op when the variable is unset', async () => {
      const scheduler = new CronScheduler(config);
      expect(await attachReliableCronExecutorIfEnabled(scheduler, { resolveProvider: () => null }, {})).toBe(false);
      expect(scheduler.hasTaskExecutor()).toBe(false);
    });
  });

  describe('job timeout', () => {
    it('reliable bridge: times out a hung LLM job and aborts its agent', async () => {
      const bridge = new CronAgentBridge({
        apiKey: '',
        maxToolRounds: 1,
        jobTimeoutMs: 150,
        enforceJobTimeout: true,
        resolveProvider: () => ({ apiKey: 'test-key', baseURL: 'http://127.0.0.1:9', model: 'test-model' }),
        notepadDir: path.join(tmpDir, 'notepads'),
      });
      const scheduler = new CronScheduler(config);
      scheduler.setTaskExecutor(bridge.createTaskExecutor());
      const job = await scheduler.addJob({
        name: 'hung', type: 'at', schedule: { at: '2035-01-01T00:00:00Z' },
        task: { type: 'message', message: 'bonjour' },
      });
      const run = await scheduler.runJobNow(job.id);
      expect(run?.status).toBe('error');
      expect(run?.error).toMatch(/timed out after 150 ms/);
      expect(agentMock.abortCurrentOperation).toHaveBeenCalledTimes(1);
      expect(agentMock.constructed[0]?.[0]).toBe('test-key');
      expect(bridge.getActiveJobCount()).toBe(0);
    });

    it('reliable bridge: starts no turn when the timeout fires while the session loads', async () => {
      agentMock.sessionLoadMs = 200;
      const bridge = new CronAgentBridge({
        apiKey: '', maxToolRounds: 1, jobTimeoutMs: 50, enforceJobTimeout: true,
        resolveProvider: () => ({ apiKey: 'test-key', baseURL: 'http://127.0.0.1:9', model: 'test-model' }),
        notepadDir: path.join(tmpDir, 'notepads'),
      });
      const scheduler = new CronScheduler(config);
      scheduler.setTaskExecutor(bridge.createTaskExecutor());
      const job = await scheduler.addJob({
        name: 'slow-session', type: 'at', schedule: { at: '2035-01-01T00:00:00Z' },
        task: { type: 'message', message: 'bonjour' },
      });
      job.resolvedSessionId = 'session-1';
      const run = await scheduler.runJobNow(job.id);
      expect(run?.error).toMatch(/timed out after 50 ms/);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(agentMock.turns).toBe(0);
    });
  });

  describe('cancelJob without an enforced timeout', () => {
    async function start(sessionLoadMs: number) {
      agentMock.sessionLoadMs = sessionLoadMs;
      const bridge = new CronAgentBridge({
        apiKey: 'test-key', maxToolRounds: 1, jobTimeoutMs: 300_000, notepadDir: path.join(tmpDir, 'notepads'),
      });
      const scheduler = new CronScheduler(config);
      scheduler.setTaskExecutor(bridge.createTaskExecutor());
      const job = await scheduler.addJob({
        name: 'libre', type: 'at', schedule: { at: '2035-01-01T00:00:00Z' }, task: { type: 'message', message: 'bonjour' },
      });
      if (sessionLoadMs > 0) job.resolvedSessionId = 'session-1';
      return { bridge, job, run: scheduler.runJobNow(job.id) };
    }

    it('stops the running turn and does not report a success', async () => {
      const { bridge, job, run } = await start(0);
      await waitFor(() => agentMock.turns === 1);
      expect(bridge.cancelJob(job.id)).toBe(true);
      const outcome = await Promise.race([run, new Promise(resolve => setTimeout(() => resolve('still running'), 3_000))]);
      expect(outcome).toMatchObject({ status: 'error', error: expect.stringMatching(/was cancelled/) });
      expect(agentMock.abortCurrentOperation).toHaveBeenCalledTimes(1);
    });

    it('starts no turn when cancelled while the session loads', async () => {
      const { bridge, job, run } = await start(200);
      await waitFor(() => agentMock.constructed.length === 1);
      bridge.cancelJob(job.id);
      expect((await run)?.status).toBe('error');
      expect(agentMock.turns).toBe(0);
    });
  });

  describe('agent turn outcome and per-run release (LLM job)', () => {
    const FAILED_TURN = 'Sorry, I encountered an error: CodeBuddy API error: Ollama API error: 404 Not Found';

    async function runLlmJob(scheduler: CronScheduler) {
      const job = await scheduler.addJob({
        name: 'llm', type: 'at', schedule: { at: '2035-01-01T00:00:00Z' },
        task: { type: 'message', message: 'bonjour' },
      });
      return scheduler.runJobNow(job.id);
    }

    async function reliableScheduler() {
      const scheduler = new CronScheduler(config);
      await attachReliableCronExecutor(scheduler, {
        resolveProvider: () => ({ apiKey: 'test-key', baseURL: 'http://127.0.0.1:9', model: 'test-model' }),
        bridge: { notepadDir: path.join(tmpDir, 'notepads') },
      });
      return scheduler;
    }

    function legacyScheduler() {
      const bridge = new CronAgentBridge({
        apiKey: 'test-key', maxToolRounds: 1, jobTimeoutMs: 300_000,
        notepadDir: path.join(tmpDir, 'notepads'),
      });
      const scheduler = new CronScheduler(config);
      scheduler.setTaskExecutor(bridge.createTaskExecutor());
      return scheduler;
    }

    it('reliable: a failed agent turn fails the run with the agent error', async () => {
      agentMock.reply = [{ type: 'assistant', content: FAILED_TURN }];
      const run = await runLlmJob(await reliableScheduler());
      expect(run?.status).toBe('error');
      expect(run?.error).toMatch(/Cron job "llm" \(.+\) agent turn failed: Sorry, I encountered an error: .*404 Not Found/);
    });

    it('reliable: a turn stopped before the end fails the run, whatever its wording', async () => {
      const stop = 'Session cost limit reached ($10.00 / $10.00). Please start a new session.';
      agentMock.reply = [{ type: 'assistant', content: stop, turnError: stop }];
      const run = await runLlmJob(await reliableScheduler());
      expect(run?.status).toBe('error');
      expect(run?.error).toContain(stop);
    });

    it('legacy bridge: the failed turn text is still recorded as a success', async () => {
      agentMock.reply = [{ type: 'assistant', content: FAILED_TURN }];
      const run = await runLlmJob(legacyScheduler());
      expect(run?.status).toBe('success');
    });

    it('reliable: a normal answer stays a success with its text', async () => {
      agentMock.reply = [{ type: 'assistant', content: 'canari-llm-ok' }];
      const run = await runLlmJob(await reliableScheduler());
      expect(run?.status, run?.error).toBe('success');
      expect(JSON.stringify(run?.result)).toContain('canari-llm-ok');
    });

    it('reliable: releases the agent instance resources after each run, success or failure, never dispose()', async () => {
      const scheduler = await reliableScheduler();
      agentMock.reply = [{ type: 'assistant', content: 'canari-llm-ok' }];
      await runLlmJob(scheduler);
      agentMock.reply = [{ type: 'assistant', content: FAILED_TURN }];
      await runLlmJob(scheduler);
      expect(agentMock.constructed).toHaveLength(2);
      expect(agentMock.releaseInstanceResources).toHaveBeenCalledTimes(2);
      // dispose() has process-wide effects (SessionEnd hook, shared ContextEngine
      // provider, RepairCoordinator singleton): the daemon must not call it.
      expect(agentMock.dispose).not.toHaveBeenCalled();
    });

    it('legacy bridge: releases only per-job resources', async () => {
      agentMock.reply = [{ type: 'assistant', content: 'canari-llm-ok' }];
      await runLlmJob(legacyScheduler());
      expect(agentMock.releaseInstanceResources).toHaveBeenCalledTimes(1);
      expect(agentMock.dispose).not.toHaveBeenCalled();
    });
  });

  describe('exitAfterReliableRun (`buddy cron run` in reliable mode)', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      process.exitCode = undefined;
    });

    it('sets the exit code and forces the exit after the grace period with an unref timer', async () => {
      vi.useFakeTimers();
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const { exitAfterReliableRun } = await import('../../src/commands/cron-cli/index.js');
      exitAfterReliableRun(1, 1500);
      expect(process.exitCode).toBe(1);
      expect(exit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1499);
      expect(exit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(exit).toHaveBeenCalledWith(1);
    });

    it('the fallback timer does not keep the event loop alive', async () => {
      const unref = vi.fn();
      vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => ({ unref })) as never);
      const { exitAfterReliableRun } = await import('../../src/commands/cron-cli/index.js');
      exitAfterReliableRun(0);
      expect(process.exitCode).toBe(0);
      expect(unref).toHaveBeenCalledTimes(1);
    });
  });

  describe('overdue `every` job after a restart', () => {
    async function persistOverdueEveryJob(everyMs: number): Promise<string> {
      const first = new CronScheduler(config);
      const job = await first.addJob({
        name: 'periodic', type: 'every', schedule: { every: everyMs },
        task: { type: 'message', message: 'tick' },
      });
      const jobs = JSON.parse(fs.readFileSync(config.persistPath, 'utf8')) as Array<Record<string, unknown>>;
      // Created long ago → overdue when the next scheduler starts (daemon restart).
      jobs[0]!.createdAt = new Date(Date.now() - 60_000).toISOString();
      delete jobs[0]!.nextRunAt;
      fs.writeFileSync(config.persistPath, JSON.stringify(jobs));
      return job.id;
    }

    /** Start a restarted scheduler and return a stopper that drains in-flight runs. */
    async function startRestarted(execute: () => Promise<unknown>) {
      const restarted = new CronScheduler(config);
      const runs = vi.spyOn(restarted as unknown as { executeJob: (...args: never[]) => Promise<unknown> }, 'executeJob');
      await restarted.start(execute);
      return async () => {
        await restarted.stop();
        // stop() does not await runs already started: drain them before removing the directory.
        await Promise.allSettled(runs.mock.results.map((result) => result.value as Promise<unknown>));
      };
    }

    it('reliable: keeps running at its period', async () => {
      vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
      await persistOverdueEveryJob(100);
      const execute = vi.fn(async () => 'ok');
      const stop = await startRestarted(execute);
      try {
        await waitFor(() => execute.mock.calls.length >= 3);
      } finally {
        await stop();
      }
      expect(execute.mock.calls.length).toBeGreaterThanOrEqual(3);
    });

    it('legacy (unset): keeps running at its period', async () => {
      await persistOverdueEveryJob(100);
      const execute = vi.fn(async () => 'ok');
      const stop = await startRestarted(execute);
      try {
        await waitFor(() => execute.mock.calls.length >= 3);
      } finally {
        await stop();
      }
      expect(execute.mock.calls.length).toBeGreaterThanOrEqual(3);
    });
  });
});

describe('cronjob tool `run` with CODEBUDDY_CRON_RELIABLE', () => {
  let cronHome: string;

  beforeEach(() => {
    cronHome = makeTmpDir('reliable-cronjob-tool-');
    vi.stubEnv('CODEBUDDY_CRON_HOME', cronHome);
    vi.resetModules();
  });

  afterEach(async () => {
    const { resetCronScheduler: reset } = await import('../../src/scheduler/cron-scheduler.js');
    await reset();
    await resetCronScheduler();
    vi.unstubAllEnvs();
    vi.resetModules();
    await removeTmpDirAsync(cronHome);
  });

  async function createScriptJob(witness: string) {
    const { createCronjobTools } = await import('../../src/tools/registry/cronjob-tools.js');
    const [tool] = createCronjobTools();
    const created = await tool!.execute({
      action: 'create', name: 'canari', at: '2035-01-01T00:00:00Z', command: appendLineCommand(witness),
    });
    expect(created.success, created.error).toBe(true);
    const job = (JSON.parse(created.output as string) as { job: { id: string } }).job;
    return { tool: tool!, jobId: job.id };
  }

  it('reliable: the script really runs (witness written)', async () => {
    vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
    const witness = path.join(cronHome, 'witness.txt');
    const { tool, jobId } = await createScriptJob(witness);
    const ran = await tool.execute({ action: 'run', id: jobId });
    expect(ran.success, ran.error).toBe(true);
    expect((JSON.parse(ran.output as string) as { run: { status: string } }).run.status).toBe('success');
    expect(countLines(witness)).toBe(1);
  });

  it('unset: a manual run still executes through the manual bridge (no fake success)', async () => {
    // Before the terminal/cron branch (30/10), an unset flag reported success while nothing
    // ran; ensureManualCronExecutor now attaches the real CronAgentBridge for manual runs.
    const witness = path.join(cronHome, 'witness.txt');
    const { tool, jobId } = await createScriptJob(witness);
    const ran = await tool.execute({ action: 'run', id: jobId });
    expect(ran.success, ran.error).toBe(true);
    expect(countLines(witness)).toBe(1);
  });
});
