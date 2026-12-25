import { checkRequestAddress, EndpointRefusedError, isOnDeviceAddress, LOCAL_RUNTIME_KEY, type EnvLike } from '../../../../src/providers/model-egress';
import { isSameDestination, pairedKey } from '../../../../src/utils/base-url';

const openAI = 'https://api.openai.com/v1';
const anthropic = 'https://api.anthropic.com';

function localVision(address: string | undefined, env: EnvLike): boolean {
  return !!address && /^https?:\/\//i.test(address) && isOnDeviceAddress(address, undefined, env);
}

/** Choose a credential only after deciding the actual vision route. */
export function visionAccess(compatible: boolean, configured: string | undefined, env: EnvLike) {
  const baseURL = (configured?.trim() || (compatible ? openAI : anthropic)).replace(/\/+$/, '');
  checkRequestAddress(baseURL);
  const primary = compatible && pairedKey(baseURL, {
    baseURL: env.OPENAI_BASE_URL?.trim() || openAI, apiKey: env.OPENAI_API_KEY,
  });
  const alternate = pairedKey(baseURL, {
    baseURL: env.ANTHROPIC_BASE_URL?.trim() || anthropic,
    apiKey: env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN,
  });
  const apiKey = primary || alternate || (localVision(baseURL, env) ? LOCAL_RUNTIME_KEY : undefined);
  if (!apiKey) throw new EndpointRefusedError('No matching API key for the vision service');
  return { apiKey, baseURL };
}

/** A per-server address override must not silently inherit the parent's key. */
export function bindVisionEnvironment(env: EnvLike, parent: EnvLike, overrides: EnvLike): void {
  // The two built-in servers have different profile precedence. When a
  // single local route is selected, neither should use the inherited one.
  const inherited = localVision(overrides.OPENAI_BASE_URL?.trim(), env) && !overrides.ANTHROPIC_BASE_URL
    ? ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL']
    : localVision(overrides.ANTHROPIC_BASE_URL?.trim(), env) && !overrides.OPENAI_BASE_URL
      ? ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_MODEL'] : [];
  for (const field of inherited) if (overrides[field] === undefined) delete env[field];

  for (const [prefix, fallback, keys] of [
    ['OPENAI', openAI, ['OPENAI_API_KEY']],
    ['ANTHROPIC', anthropic, ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']],
  ] as const) {
    const field = prefix + '_BASE_URL';
    if (isSameDestination(parent[field] || fallback, env[field] || fallback)) continue;
    for (const key of keys) if (!overrides[key]) delete env[key];
  }
}
