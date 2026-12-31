import type { StartupModelDecision } from '../../src/config/model-catalogue.js';
import { resolveModelAccess } from '../../src/providers/model-access.js';

/** The access of a session that starts on an alias; throws the refusal a launch would print. */
export function launchFromAlias(
  current: { apiKey: string; baseURL: string; model: string },
  decision: Pick<StartupModelDecision, 'model' | 'provider' | 'baseUrl'>,
  env: Record<string, string | undefined>,
  cli: { apiKey?: string; baseURL?: string } = {},
): { apiKey: string; baseURL: string; model: string } {
  const { apiKey = '', baseURL = '', model = '', refusal } = resolveModelAccess({
    model: decision.model ?? current.model,
    flags: cli,
    named: { provider: decision.provider, baseURL: decision.baseUrl },
    found: current,
    env,
  });
  if (refusal) throw new Error(refusal);
  return { apiKey, baseURL, model };
}
