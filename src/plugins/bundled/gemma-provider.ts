import { modelFetch } from '../../providers/model-egress.js';
/**
 * Gemma 4 Provider Plugin (Bundled)
 *
 * Wraps Google's Gemma 4 as a plugin-based LLM provider.
 * Designed to integrate specifically with the Gemini/Google API endpoints
 * assuming Gemma 4 is hosted via Google AI Studio or Vertex AI.
 * 
 * Supports the 5-phase onboarding lifecycle.
 */

import { fallbackData } from '../../config/model-fallbacks.js';
import { UNKNOWN_MODEL_LIMITS } from '../../config/model-limits.js';
import { getModelToolConfig } from '../../config/model-tools.js';
import { logger } from '../../utils/logger.js';
import type { PluginProvider, DiscoveredModel, ProviderOnboardingHooks } from '../types.js';
import { findRuntimeProvider } from '../../providers/provider-catalog.js';

export const GEMMA_PROVIDER_ID = 'bundled-gemma4';

const { defaultModel, models } = fallbackData.gemmaPlugin;

/** GROK_MODEL is the global override: here it only counts when it names a Gemma model. */
function selectedGemmaModel(): string {
  const override = process.env.GROK_MODEL?.trim();
  return override?.startsWith('gemma') ? override : defaultModel;
}

/**
 * Build onboarding hooks for Gemma 4 provider.
 */
function buildOnboardingHooks(apiKey: string): ProviderOnboardingHooks {
  return {
    auth: async () => {
      try {
        if (!apiKey) {
          return { valid: false, error: 'GEMINI_API_KEY environment variable is not set.' };
        }
        return { valid: true };
      } catch (err: any) {
        return { valid: false, error: err.message };
      }
    },
    'wizard.onboarding': async () => {
      if (apiKey) {
        return { success: true, message: 'Gemma 4 authenticated.' };
      }
      return {
        success: false,
        message: 'Please set your GEMINI_API_KEY environment variable to use Gemma 4 models.',
      };
    },
    'discovery.run': async () => {
      // In a real implementation, we might call the Google AI Studio ListModels API.
      // For now, we return the list of the data.
      try {
        const discovered: DiscoveredModel[] = Object.entries(models).map(
          ([id, name]) => ({
            id,
            name,
            contextWindow: getModelToolConfig(id).contextWindow ?? UNKNOWN_MODEL_LIMITS.contextWindow,
            description: `Google Gemma 4 model (${name})`,
            capabilities: ['chat', 'tools'],
          }),
        );
        return discovered;
      } catch (err) {
        logger.error('[GemmaProvider] discovery failed', { error: String(err) });
        return [];
      }
    },
    'wizard.modelPicker': async (models: DiscoveredModel[]) => {
      const first = models[0];
      if (!first) return defaultModel;
      return first.id;
    },
    onModelSelected: async (modelId: string) => {
      logger.info(`[GemmaProvider] Selected model: ${modelId}`);
    },
  };
}

/**
 * The Gemma 4 Provider Plugin class
 */
export class GemmaProviderPlugin implements PluginProvider {
  id = GEMMA_PROVIDER_ID;
  name = 'Google Gemma 4';
  type = 'llm' as const;
  priority = 10;
  
  onboarding?: ProviderOnboardingHooks;
  private readonly apiKey: string;

  constructor() {
    // We expect the user to use the same key as Gemini for Google AI Studio
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
    this.onboarding = buildOnboardingHooks(apiKey);
    this.apiKey = apiKey;
  }

  async initialize(): Promise<void> {
    logger.debug('[GemmaProvider] initialized');
  }

  async chat(messages: any[]): Promise<string> {
    if (!this.apiKey) throw new Error('Gemma Provider requires GEMINI_API_KEY to be set.');
    if (!messages.length) throw new Error('No messages provided');
    const base = findRuntimeProvider('gemini')!.defaultBaseURL;
    const url = `${base}/models/${encodeURIComponent(selectedGemmaModel())}:generateContent`;
    const response = await modelFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify({ contents: messages.map(msg => ({
        role: msg.role === 'user' ? 'user' : 'model', parts: [{ text: msg.content || '' }],
      })) }),
    });
    if (!response.ok) throw new Error(`Gemma API error: ${response.status}`);
    const data = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    return data.candidates?.[0]?.content?.parts?.map(part => part.text).join('') ?? '';
  }

  async complete(prompt: string): Promise<string> {
    return this.chat([{ role: 'user', content: prompt }]);
  }
}

export function createGemmaProvider(): PluginProvider | null {
    // Only return if user wants to use it (or is onboarding)
    return new GemmaProviderPlugin();
}
