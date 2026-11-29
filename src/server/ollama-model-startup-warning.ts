/**
 * Startup check for `buddy server` on a local Ollama provider.
 *
 * With OLLAMA_HOST set and no OLLAMA_MODEL, the server answers with the
 * catalogue default model (by design), which may not be installed on that
 * Ollama. Say so once at startup instead of letting the first request fail.
 */
import { fetchOllamaTags } from '../providers/local-model-resolver.js';

export interface OllamaStartupCheckInput {
  provider: string | undefined;
  baseURL: string | undefined;
  model: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Where the model name came from, when not the environment or the catalogue. */
  origin?: string;
}

function isInstalled(model: string, tags: readonly string[]): boolean {
  const wanted = model.trim().toLowerCase();
  const withTag = wanted.includes(':') ? wanted : `${wanted}:latest`;
  return tags.some((tag) => {
    const name = tag.trim().toLowerCase();
    return name === wanted || name === withTag;
  });
}

/**
 * Returns the warning to log, or `null` when there is nothing to say
 * (not Ollama, Ollama unreachable, or the model is installed).
 */
export async function checkServerOllamaModel(input: OllamaStartupCheckInput): Promise<string | null> {
  if (input.provider !== 'ollama' || !input.baseURL || !input.model.trim()) return null;
  const tags = await fetchOllamaTags(input.baseURL, {
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  });
  if (tags === null || isInstalled(input.model, tags)) return null;
  const env = input.env ?? process.env;
  const explicit = Boolean(env.OLLAMA_MODEL?.trim() || env.GROK_MODEL?.trim());
  const origin = input.origin ?? (explicit ? 'configured' : 'catalogue default, OLLAMA_MODEL is not set');
  const installed = tags.length > 0 ? tags.slice(0, 5).join(', ') : 'none';
  return [
    `Ollama model "${input.model}" (${origin}) is not installed on ${input.baseURL}.`,
    `Installed: ${installed}. Set OLLAMA_MODEL to one of them, or run: ollama pull ${input.model}`,
  ].join(' ');
}

/**
 * Startup wiring of `buddy server`: same provider resolution as the routes,
 * including the local provider persisted by `buddy onboard` (no OLLAMA_HOST).
 */
export async function serverOllamaStartupWarning(
  options: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv } = {},
): Promise<string | null> {
  const { resolveServerAgentConfig, resolveServerProviderOrigin } = await import('./agent-adapter.js');
  const agentConfig = resolveServerAgentConfig();
  const { provider, fromUserSettings } = resolveServerProviderOrigin();
  return checkServerOllamaModel({
    provider,
    baseURL: agentConfig.baseURL,
    model: agentConfig.model,
    ...(fromUserSettings ? { origin: 'from user-settings.json' } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
}
