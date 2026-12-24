/**
 * `buddy insights tools` runs in another process than the one that executed
 * the tools: executions must reach the disk and be read before the snapshot.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { approveSandboxUnavailableEscalations, clearSandboxEscalationBridge } from '../helpers/sandbox-escalation-bridge.js';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { resetToolAnalytics, ToolAnalytics } from '../../src/analytics/tool-analytics.js';
import { registerInsightsCommands } from '../../src/commands/cli/insights-command.js';
import { RunStore } from '../../src/observability/run-store.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

const call = (name: string, args: Record<string, unknown>) => ({
  id: `call-${name}`,
  type: 'function' as const,
  function: { name, arguments: JSON.stringify(args) },
});

describe('tool analytics across processes', () => {
  let home: string;
  let workDir: string;
  let dataDir: string;
  let store: RunStore;


  const handler = () => {
    const created = new ToolHandler({
      checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never,
      hooksManager: { executeHooks: vi.fn(async () => []) } as never,
      marketplace: { executeTool: vi.fn() } as never,
      repairCoordinator: { isRepairEnabled: vi.fn(() => false) } as never,
    });
    created.restoreWorkingDirectory(workDir);
    return created;
  };

  /** What a new `buddy insights tools --json` process prints. */
  const insightsOfNewProcess = async () => {
    resetToolAnalytics();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const program = new Command().exitOverride();
    registerInsightsCommands(program);
    await program.parseAsync(['insights', 'tools', '--json'], { from: 'user' });
    const printed = String(log.mock.calls.at(-1)?.[0]);
    log.mockRestore();
    return (JSON.parse(printed) as { tools: { totalExecutions: number; uniqueTools: number } })
      .tools;
  };

  const persisted = async () => {
    const reader = new ToolAnalytics(dataDir);
    await reader.load();
    return reader;
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'analytics-home-'));
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'analytics-work-'));
    dataDir = path.join(home, '.codebuddy', 'analytics');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    fs.writeFileSync(path.join(workDir, 'note.txt'), 'hello\n');
    // The shell launcher inspects the Git metadata of the directory it runs in.
    execFileSync('git', ['init', '-q'], { cwd: workDir });
    store = new RunStore(path.join(home, 'runs'));
    (RunStore as unknown as { _instance: RunStore | null })._instance = store;
    ConfirmationService.getInstance().setSessionFlag('allOperations', true);
    resetToolAnalytics();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearSandboxEscalationBridge(ConfirmationService.getInstance());
    ConfirmationService.getInstance().resetSession();
    resetToolAnalytics();
    store.dispose();
    (RunStore as unknown as { _instance: RunStore | null })._instance = null;
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('shows an executed tool to a later insights process', async () => {
    await handler().executeTool(call('view_file', { path: 'note.txt' }));

    expect(await insightsOfNewProcess()).toMatchObject({ totalExecutions: 1, uniqueTools: 1 });
  });

  it('counts a bash command run through the streaming path', async () => {
    approveSandboxUnavailableEscalations(ConfirmationService.getInstance());
    const run = handler().executeToolStreaming(call('bash', { command: 'echo streamed' }));
    let step = await run.next();
    while (!step.done) step = await run.next();
    expect(step.value).toMatchObject({ success: true });

    expect(await insightsOfNewProcess()).toMatchObject({ totalExecutions: 1 });
  });

  it('reads the saved file before printing', async () => {
    const earlier = new ToolAnalytics(dataDir);
    earlier.recordSuccess('grep', 5);
    earlier.recordSuccess('grep', 5);
    await earlier.save();

    expect(await insightsOfNewProcess()).toMatchObject({ totalExecutions: 2 });
  });

  it('keeps what was recorded before the saved file was read', async () => {
    const earlier = new ToolAnalytics(dataDir);
    earlier.recordSuccess('grep', 5);
    await earlier.save();

    const later = new ToolAnalytics(dataDir);
    later.recordSuccess('grep', 5);
    await later.load();

    expect(later.getToolStats('grep')?.totalExecutions).toBe(2);
    await later.save();
    expect((await persisted()).getToolStats('grep')?.totalExecutions).toBe(2);
  });

  it('adds up two processes that save in turn, without counting twice', async () => {
    const first = new ToolAnalytics(dataDir);
    const second = new ToolAnalytics(dataDir);
    first.recordSuccess('grep', 10);
    second.recordFailure('grep', 30, 'boom');
    await first.save();
    await second.save();
    await first.save();

    expect((await persisted()).getToolStats('grep')).toMatchObject({
      totalExecutions: 2,
      successCount: 1,
      failureCount: 1,
      successRate: 50,
      avgDuration: 20,
      commonErrors: ['boom'],
    });
  });

  it('keeps a tool chain seen across two processes', async () => {
    for (let run = 0; run < 2; run++) {
      const analytics = new ToolAnalytics(dataDir);
      analytics.recordSuccess('view_file', 1);
      analytics.recordSuccess('bash', 1);
      await analytics.save();
    }

    expect((await persisted()).getCommonChains()).toMatchObject([
      { tools: ['view_file', 'bash'], frequency: 2 },
    ]);
  });

  it('forgets the saved executions after clear and save', async () => {
    const analytics = new ToolAnalytics(dataDir);
    analytics.recordSuccess('grep', 10);
    await analytics.save();
    analytics.clear();
    await analytics.save();

    expect((await persisted()).getAllToolStats()).toEqual([]);
  });

  it('writes an owner-only file and leaves no temporary or lock behind', async () => {
    const analytics = new ToolAnalytics(dataDir);
    analytics.recordSuccess('grep', 10);
    await analytics.save();

    expect(fs.readdirSync(dataDir)).toEqual(['tool-analytics.json']);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(dataDir, 'tool-analytics.json')).mode & 0o777).toBe(0o600);
    }
  });
});
