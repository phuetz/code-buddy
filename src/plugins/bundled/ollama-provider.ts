import { modelFetch } from '../../providers/model-egress.js';
/**
 * Ollama Provider Plugin (Bundled)
 *
 * Wraps a local Ollama instance as a plugin-based LLM provider.
 * Gated by OLLAMA_HOST environment variable (defaults to http://127.0.0.1:11434).
 * Includes onboarding hooks for auth, discovery, and model picking.
 *
 * Native Engine v2026.3.19 — Provider Plugin Onboarding Architecture.
 */

import { fallbackData } from '../../config/model-fallbacks.js';
import { getStartupProviderModels } from '../../config/provider-model-data.js';
import { logger } from '../../utils/logger.js';
import type { PluginProvider, DiscoveredModel, ProviderOnboardingHooks } from '../types.js';
import { getOllamaBaseUrl } from '../../utils/ollama-url.js';

export const OLLAMA_PROVIDER_ID = 'bundled-ollama';

/** Default Ollama API endpoint */
const DEFAULT_OLLAMA_HOST = getOllamaBaseUrl();

/**
 * Resolve the Ollama base URL from environment or default.
 */
function getOllamaHost(): string {
  return process.env.OLLAMA_HOST || DEFAULT_OLLAMA_HOST;
}

/**
 * Known context-window sizes for popular Ollama models.
 * Falls back to 4096 for unknown models.
 */
const knownContextWindows = new Map(Object.entries(getStartupProviderModels().ollama.contextWindows));

const DEFAULT_CONTEXT_WINDOW = 4096;

/**
 * Ollama /api/tags response shape
 */
interface OllamaTagsResponse {
  models?: Array<{
    name: string;
    model?: string;
    size?: number;
    digest?: string;
    details?: {
      family?: string;
      parameter_size?: string;
      quantization_level?: string;
    };
  }>;
}

/**
 * Infer context window for an Ollama model name.
 */
function inferContextWindow(modelName: string): number {
  const [baseName = modelName] = modelName.split(':');
  return knownContextWindows.get(modelName) ?? knownContextWindows.get(baseName) ?? DEFAULT_CONTEXT_WINDOW;
}

/**
 * Build onboarding hooks for Ollama provider.
 */
function buildOnboardingHooks(): ProviderOnboardingHooks {
  const host = getOllamaHost();

  return {
    async auth() {
      try {
        const response = await modelFetch(host, { signal: AbortSignal.timeout(5000) });
        if (response.ok) {
          return { valid: true };
        }
        return { valid: false, error: `Ollama returned HTTP ${response.status}` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { valid: false, error: `Cannot reach Ollama at ${host}: ${msg}` };
      }
    },

    async 'discovery.run'() {
      const url = `${host}/api/tags`;
      const response = await modelFetch(url, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) {
        throw new Error(`Ollama /api/tags returned HTTP ${response.status}`);
      }

      const data = (await response.json()) as OllamaTagsResponse;
      const models: DiscoveredModel[] = (data.models ?? []).map((m) => {
        const name = m.name || m.model || 'unknown';
        const details = m.details;
        const capabilities: string[] = [];
        if (details?.family) capabilities.push(details.family);
        if (details?.parameter_size) capabilities.push(details.parameter_size);
        if (details?.quantization_level) capabilities.push(details.quantization_level);

        return {
          id: name,
          name,
          contextWindow: inferContextWindow(name),
          description: details?.parameter_size
            ? `${name} (${details.parameter_size})`
            : name,
          capabilities,
        };
      });

      return models;
    },

    async 'wizard.modelPicker'(models: DiscoveredModel[]) {
      // Default: pick the first model available
      return models[0]?.id ?? '';
    },

    async onModelSelected(modelId: string) {
      logger.debug(`Ollama: model "${modelId}" selected`);
    },
  };
}

/**
 * Create the Ollama bundled provider.
 * Returns null if OLLAMA_HOST is not set (provider not activated).
 */
export function createOllamaProvider(): PluginProvider | null {
  const host = getOllamaHost();

  // Only auto-activate when OLLAMA_HOST is explicitly set
  // (local development may have Ollama running but user may not want it as a provider)
  if (!process.env.OLLAMA_HOST) return null;

  return {
    id: OLLAMA_PROVIDER_ID,
    name: 'Ollama',
    type: 'llm',
    priority: 2,
    config: {
      baseUrl: host,
    },
    onboarding: buildOnboardingHooks(),

    async initialize() {
      logger.debug(`Ollama bundled provider initialized (host: ${host})`);
    },

    async shutdown() {
      logger.debug('Ollama bundled provider shutdown');
    },

    async chat(messages: Array<{ role: string; content: string }>) {
      const response = await modelFetch(`${host}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: fallbackData.ollamaPluginDefault,
          messages,
          stream: false,
        }),
      });

      if (!response.ok) {
        throw new Error(`Ollama API error: ${response.status} ${response.statusText}`);
      }

      const data = await response.json() as {
        message?: { content?: string };
      };
      return data.message?.content ?? '';
    },

    async complete(prompt: string) {
      return this.chat!([{ role: 'user', content: prompt }]);
    },
  };
}
