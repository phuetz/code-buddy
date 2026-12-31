/**
 * The cancellation follows what a tool waits for, and only that. Work that
 * outlives the turn (schedule, delivery, session, someone else's queued task)
 * must not inherit it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { SessionRegistry } from '../../src/agent/multi-agent/session-registry.js';
import { LaneQueue } from '../../src/concurrency/lane-queue.js';
import { CronScheduler } from '../../src/scheduler/cron-scheduler.js';
import { scheduleAvatarDelivery } from '../../src/tools/gpu-avatar-delivery.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { isTurnCancelled, runWithTurnSignal } from '../../src/utils/turn-cancellation.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let dir: string;
let turn: AbortController;
beforeEach(() => { dir = makeTmpDir('detache-'); turn = new AbortController(); });
afterEach(async () => { await removeTmpDirAsync(dir); });

describe('independent work started by a cancelled turn', () => {
  it('a scheduled job runs outside the turn that created it', async () => {
    const scheduler = new CronScheduler({ persistPath: path.join(dir, 'jobs.json'), historyPath: path.join(dir, 'runs') });
    const seen: boolean[] = [];
    scheduler.setTaskExecutor(async () => { seen.push(isTurnCancelled()); return { success: true }; });
    await scheduler.start();
    try {
      await runWithTurnSignal(turn.signal, () => scheduler.addJob({
        name: 'plus-tard', type: 'at', schedule: { at: new Date(Date.now() + 200).toISOString() },
        task: { type: 'message', message: 'bonjour' },
      }));
      turn.abort();
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
      expect(seen).toEqual([false]);
    } finally { await scheduler.stop(); }
  });

  it.each(['false', 'true'])('keeps a one-shot deadline crossed while saving (reliable=%s)', async reliable => {
    vi.stubEnv('CODEBUDDY_CRON_RELIABLE', reliable);
    vi.useFakeTimers({ toFake: ['Date'] });
    const scheduler = new CronScheduler({ persistPath: path.join(dir, 'jobs.json'), historyPath: path.join(dir, 'runs') });
    const seen: boolean[] = [];
    const storage = scheduler as unknown as { persistJobs(change?: unknown): Promise<void> };
    const persist = storage.persistJobs.bind(scheduler);
    try {
      await scheduler.start(async () => { seen.push(isTurnCancelled()); return { success: true }; });
      const deadline = Date.now() + 200;
      vi.spyOn(storage, 'persistJobs').mockImplementationOnce(async (...args) => {
        await persist(...args);
        expect(JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'), 'utf8'))).toMatchObject([{ name: 'one-shot', runCount: 0 }]);
        turn.abort();
        vi.setSystemTime(deadline + 1);
      });
      const add = (at: number) => scheduler.addJob({
        name: 'one-shot', type: 'at', schedule: { at: new Date(at).toISOString() },
        task: { type: 'message', message: 'bonjour' },
      });
      const job = await runWithTurnSignal(turn.signal, () => add(deadline));
      await vi.waitFor(() => expect(job.runCount).toBe(1));
      await vi.waitFor(async () => expect(await scheduler.getRunHistory(job.id)).toHaveLength(1));
      const expired = await add(deadline);
      expect(expired.nextRunAt).toBeUndefined();
      expect(expired.runCount).toBe(0);
      expect(seen).toEqual([false]);
    } finally {
      await scheduler.stop();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('an avatar delivery keeps going', async () => {
    const seen: boolean[] = [];
    const client = { status: vi.fn(async () => {
      await pause(20);
      seen.push(isTurnCancelled());
      return { status: 'failed', error: 'fin du test' };
    }), downloadArtifact: vi.fn() };
    runWithTurnSignal(turn.signal, () => scheduleAvatarDelivery(
      client as never, 'job-detache', { turnId: 't', channelTarget: { channel: 'telegram', conversationId: '1' } } as never,
    ));
    turn.abort();
    await vi.waitFor(() => expect(seen).toEqual([false]));
  });

  it('listeners of a spawned session are not part of the turn', async () => {
    const registry = new SessionRegistry({ persistPath: dir } as never);
    const parent = registry.createSession({ kind: 'main', agentId: 'a' } as never);
    let later: Promise<boolean> | undefined;
    registry.on('session:spawn', () => { later = pause(20).then(() => isTurnCancelled()); });
    runWithTurnSignal(turn.signal, () => registry.spawnSession({ parentSessionId: parent.id, task: 'x' } as never));
    turn.abort();
    expect(await later).toBe(false);
  });

  it.each(['session:created', 'session:message', 'session:message-sent', 'session:awaiting-reply'])('nor those of %s', async (event) => {
    const registry = new SessionRegistry({ persistPath: dir } as never);
    const source = registry.createSession({ kind: 'main', agentId: 'a' } as never);
    const target = registry.createSession({ kind: 'main', agentId: 'b' } as never);
    let later: Promise<boolean> | undefined;
    registry.on(event, () => { later = pause(20).then(() => isTurnCancelled()); });
    runWithTurnSignal(turn.signal, () => {
      registry.createSession({ kind: 'main', agentId: 'c' } as never);
      void registry.sendToSession(source.id, target.key, 'x', event === 'session:awaiting-reply' ? 0.05 : 0);
    });
    turn.abort();
    expect(await later).toBe(false);
  });

  it('nor the clock of the scheduler and the listeners of its jobs', async () => {
    const scheduler = new CronScheduler({ persistPath: path.join(dir, 'jobs.json'), historyPath: path.join(dir, 'runs'), tickIntervalMs: 20 });
    const seen: Record<string, boolean> = {};
    const note = (name: string) => () => { void pause(20).then(() => { seen[name] ??= isTurnCancelled(); }); };
    vi.spyOn(scheduler as unknown as { tick(): Promise<void> }, 'tick').mockImplementation(async () => { seen.tick ??= isTurnCancelled(); });
    scheduler.on('job:created', note('created'));
    scheduler.on('job:updated', note('updated'));
    try {
      await runWithTurnSignal(turn.signal, async () => {
        const starting = scheduler.start();
        turn.abort();
        await starting;
        const job = await scheduler.addJob({
          name: 'x', type: 'every', schedule: { every: 3_600_000 }, task: { type: 'message', message: 'x' },
        });
        await scheduler.updateJob(job.id, { name: 'y' });
      });
      await vi.waitFor(() => expect(seen).toEqual({ tick: false, created: false, updated: false }));
    } finally { await scheduler.stop(); }
  });
});

describe('a queued task keeps the turn that queued it, not the one that drains the queue', () => {
  it.each([
    ['task without a turn, queue drained by a cancelled turn', false],
    ['task of a cancelled turn, queue drained outside any turn', true],
  ])('%s', async (_label, taskBelongsToTurn) => {
    const queue = new LaneQueue();
    const inTurn = <T>(work: () => T) => runWithTurnSignal(turn.signal, work);
    const outside = <T>(work: () => T) => work();
    const [first, second] = taskBelongsToTurn ? [outside, inTurn] : [inTurn, outside];
    const running = first(() => queue.enqueue('l', async () => { await pause(30); }));
    const seen = second(() => queue.enqueue('l', async () => isTurnCancelled()));
    turn.abort();
    await running;
    expect(await seen).toBe(taskBelongsToTurn);
  });
});

describe('a nested tool call without its own signal', () => {
  // The approval must not be what stops the call: everything is confirmed.
  const setup = () => {
    vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
    const executeTool = vi.fn().mockResolvedValue('ok');
    const handler = new ToolHandler({
      checkpointManager: {} as never,
      hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
      marketplace: { executeTool } as never,
      repairCoordinator: { isRepairEnabled: () => false } as never,
    });
    handler.setWorkingDirectory(dir);
    return { handler, executeTool };
  };
  const call = (name: string, args: Record<string, unknown>) =>
    ({ id: `imbrique-${name}`, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } });
  const file = () => path.join(dir, 'trace.txt');
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([['cancelled', true], ['live (witness)', false]])('follows the turn: %s', async (_label, cancelled) => {
    const { handler, executeTool } = setup();
    if (cancelled) turn.abort();
    await runWithTurnSignal(turn.signal, async () => {
      const plugin = await handler.executeTool(call('plugin__x', {}));
      const bash = await handler.executeTool(call('bash', { command: 'echo x > trace.txt' }));
      const stream = handler.executeToolStreaming(call('bash', { command: 'echo x > trace.txt' }));
      let step = await stream.next();
      while (!step.done) step = await stream.next();
      for (const result of [plugin, bash, step.value]) {
        expect(result.success, result.error).toBe(!cancelled);
        if (cancelled) expect(result.error).toContain('cancelled');
      }
    });
    expect(executeTool).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    expect(fs.existsSync(file())).toBe(!cancelled);
  });

  it('the bash tool called directly starts nothing', async () => {
    turn.abort();
    const result = await runWithTurnSignal(turn.signal, () => new BashTool().execute('echo x > trace.txt', 5_000, dir));
    expect(result.success).toBe(false);
    expect(fs.existsSync(file())).toBe(false);
  });
});
