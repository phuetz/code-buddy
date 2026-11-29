import type { CronScheduler } from './cron-scheduler.js';

/** Manual CLI/tool runs need the same real executor as scheduled daemon runs. */
export async function ensureManualCronExecutor(scheduler: CronScheduler): Promise<void> {
  // Keep the host's executor (including its provider and observability settings).
  if (scheduler.hasTaskExecutor()) return;
  const [{ CronAgentBridge }, { detectProviderFromEnv }] = await Promise.all([
    import('../daemon/cron-agent-bridge.js'), import('../utils/provider-detector.js'),
  ]);
  const provider = detectProviderFromEnv();
  const bridge = new CronAgentBridge({
    apiKey: provider?.apiKey ?? '',
    baseURL: provider?.baseURL,
    model: process.env.GROK_MODEL || provider?.defaultModel,
    maxToolRounds: 20,
    jobTimeoutMs: 300_000,
    notepadDir: scheduler.notepadDir,
  });
  scheduler.setTaskExecutor(bridge.createTaskExecutor());
}
