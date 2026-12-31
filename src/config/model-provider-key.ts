/** Provider-family classification backed by validated fallback prefixes. */
import { fallbackData, type ProviderKey } from './model-fallbacks.js';

export function inferProvider(modelId: string): ProviderKey | null {
  if (!modelId) return null;
  const lower = modelId.toLowerCase();

  if (lower.startsWith('grok-')) return 'xai';
  if (lower.startsWith('gpt-') || fallbackData.openaiReasoningPrefixes.some(p => lower.startsWith(p))) return 'openai';
  if (lower.startsWith('claude-')) return 'anthropic';
  if (lower.startsWith('gemini-')) return 'google';
  if (lower.startsWith('deepseek')) return 'deepseek';
  if (lower.startsWith('devstral') || lower.startsWith('mistral') || lower.startsWith('mixtral')) return 'mistral';
  if (fallbackData.ollamaModelPrefixes.some(p => lower.startsWith(p))) return 'ollama';

  return null;
}

export function canonicalModelProvider(provider: string): string {
  return ({ xai: 'grok', google: 'gemini', claude: 'anthropic', 'lm-studio': 'lmstudio', 'chatgpt-oauth': 'chatgpt' } as Record<string, string>)[provider] ?? provider;
}
