import type { CronScheduler } from './cron-scheduler.js';

/** Manual CLI/tool runs need the same real executor as scheduled daemon runs. */
export async function ensureManualCronExecutor(scheduler: CronScheduler): Promise<void> {
  // Keep the host's executor (including its provider and observability settings).
  if (scheduler.hasTaskExecutor()) return;
  const [{ CronAgentBridge }, { findCronEndpoint }] = await Promise.all([
    import('../daemon/cron-agent-bridge.js'), import('../daemon/cron-endpoint.js'),
  ]);
  const bridge = new CronAgentBridge({
    apiKey: '',
    resolveProvider: findCronEndpoint,
    maxToolRounds: 20,
    jobTimeoutMs: 300_000,
    notepadDir: scheduler.notepadDir,
  });
  scheduler.setTaskExecutor(bridge.createTaskExecutor());
}
