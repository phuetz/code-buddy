import { resolveAuxiliaryLlm } from '../providers/auxiliary-llm.js';
import type { CronProviderCredentials } from './cron-agent-bridge.js';

/**
 * Key, address and model of a scheduled job, read when the job runs: the running
 * session, else the provider configured on this machine. `null` without one.
 */
export function findCronEndpoint(): CronProviderCredentials | null {
  const decision = resolveAuxiliaryLlm({ role: 'cron', ownRoleOnly: true });
  if (decision.status !== 'resolved') return null;
  const { apiKey, baseURL, defaultModel } = decision.provider;
  return { apiKey, baseURL, model: defaultModel };
}
