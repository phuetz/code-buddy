/**
 * Reliable cron — opt-in `CODEBUDDY_CRON_RELIABLE=true|1` (docs/cron-fiable.md).
 *
 * Without it, `buddy cron` jobs are only executed when the daemon also runs the
 * learning daemon AND a Grok key is present; every other entry point
 * (`buddy cron run`, the `cronjob` tool, `POST /api/cron/jobs/:id/trigger`)
 * runs jobs without an executor, which records a fake `success`.
 *
 * With it:
 *  - every entry point attaches a real executor (CronAgentBridge) before running;
 *  - provider-free jobs (script, watchdog, skill) never need an API key;
 *  - LLM jobs resolve their provider per job through the shared
 *    `resolveCommandProvider()` (any configured provider, not only Grok) and
 *    fail with an explicit error when none is configured;
 *  - `jobTimeoutMs` is enforced;
 *  - the scheduler refuses to report a run without executor as a success.
 *
 * When the variable is unset nothing here is called: byte-identical behaviour.
 */

import type { CronScheduler } from '../scheduler/cron-scheduler.js';
import { isReliableCronEnv } from '../scheduler/cron-scheduler.js';
import { logger } from '../utils/logger.js';
import { CronAgentBridge, type BridgeConfig, type CronProviderCredentials } from './cron-agent-bridge.js';

export { isReliableCronEnv as isReliableCronEnabled };

export interface AttachReliableCronOptions {
  /** Override provider resolution (tests). Defaults to `resolveCommandProvider()`. */
  resolveProvider?: () => CronProviderCredentials | null;
  /** Job timeout in ms (default: the bridge default, 5 minutes). */
  jobTimeoutMs?: number;
  /** Extra bridge settings (e.g. runStore). */
  bridge?: Partial<Pick<BridgeConfig, 'runStore' | 'notepadDir' | 'maxToolRounds'>>;
  /** Replace an executor already attached (default: keep it). */
  replace?: boolean;
}

/**
 * Default lazy provider resolution: the same resolver as the one-shot LLM
 * commands (`buddy research`, `buddy flow`, `buddy film`…). Loaded lazily so a
 * provider-free job never imports the provider stack.
 */
async function loadDefaultResolver(): Promise<() => CronProviderCredentials | null> {
  const { resolveCommandProvider } = await import('../commands/llm-provider-resolution.js');
  return () => {
    try {
      const resolved = resolveCommandProvider();
      return resolved ? { apiKey: resolved.apiKey, baseURL: resolved.baseURL, model: resolved.model } : null;
    } catch (error) {
      logger.warn('Reliable cron: provider resolution failed', { error: String(error) });
      return null;
    }
  };
}

/**
 * Build the reliable CronAgentBridge (lazy provider, enforced timeout, a failed
 * agent turn fails the run, per-run agent resources released).
 */
export async function createReliableCronBridge(options: AttachReliableCronOptions = {}): Promise<CronAgentBridge> {
  const resolveProvider = options.resolveProvider ?? (await loadDefaultResolver());
  return new CronAgentBridge({
    apiKey: '',
    maxToolRounds: options.bridge?.maxToolRounds ?? 20,
    jobTimeoutMs: options.jobTimeoutMs ?? 300_000,
    resolveProvider,
    enforceJobTimeout: true,
    strictAgentOutcome: true,
    releaseAgentResources: true,
    ...(options.bridge?.runStore ? { runStore: options.bridge.runStore } : {}),
    ...(options.bridge?.notepadDir ? { notepadDir: options.bridge.notepadDir } : {}),
  });
}

/**
 * Attach a reliable executor to the scheduler. Keeps an executor already
 * attached unless `replace` is set. Returns true when it attached one.
 */
export async function attachReliableCronExecutor(
  scheduler: CronScheduler,
  options: AttachReliableCronOptions = {},
): Promise<boolean> {
  if (scheduler.hasTaskExecutor() && !options.replace) return false;
  const bridge = await createReliableCronBridge(options);
  scheduler.setTaskExecutor(bridge.createTaskExecutor());
  return true;
}

/**
 * Entry-point helper: attach the reliable executor only when
 * `CODEBUDDY_CRON_RELIABLE` is enabled. No-op (and no import side effect
 * beyond this module) otherwise.
 */
export async function attachReliableCronExecutorIfEnabled(
  scheduler: CronScheduler,
  options: AttachReliableCronOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (!isReliableCronEnv(env)) return false;
  return attachReliableCronExecutor(scheduler, options);
}
