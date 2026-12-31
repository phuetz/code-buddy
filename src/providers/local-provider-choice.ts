import { t } from '../i18n/index.js';
import { isConversationalModel } from '../config/model-discovery-cache.js';
import { selectOllamaModel } from '../doctor/ollama-model-selection.js';
import { isLoopbackHttpUrl } from '../security/ssrf-guard.js';
import { normalizeBaseURL } from '../utils/base-url.js';
import { detectOllama } from '../wizard/environment-detection.js';
import { availableMemoryBytes, rankLocalModelsForCoding } from '../wizard/local-model-ranking.js';
import { discoverProviderModelDetails, isModelIdentifier } from './model-discovery.js';
import { resolveProviderFromCatalog } from './provider-catalog.js';

interface LocalChoice {
  baseURL: string;
  model?: string;
  warning?: string;
}

/** Probe only the selected runtime, without carrying a key from another service. */
export async function localProviderChoice(
  provider: string,
  requested: string | undefined,
  saved: { baseURL?: string; model?: string; defaultModel?: string },
): Promise<LocalChoice> {
  const runtime = resolveProviderFromCatalog({ providerOverride: provider, env: process.env })!;
  const baseURL = normalizeBaseURL(saved.baseURL || runtime.baseURL);
  let names: string[] | undefined;
  let selected: string | undefined;
  const preferred = [saved.model, saved.defaultModel];
  try {
    if (provider === 'ollama') {
      const probe = await detectOllama(baseURL);
      if (probe.available) {
        const candidates = (probe.modelDetails ?? []).filter(item => isModelIdentifier(item.name));
        names = candidates.map(item => item.name);
        if (!requested) selected = selectOllamaModel(candidates, availableMemoryBytes(), {
          remote: !isLoopbackHttpUrl(baseURL), preferred,
        }).model ?? undefined;
      }
    } else {
      const models = await discoverProviderModelDetails({ provider, baseURL, timeoutMs: 1500 });
      names = models.map(item => item.id);
      // OpenAI-compatible servers advertise served models without weight sizes.
      const chat = models.filter(isConversationalModel).map(({ id }) => ({ name: id }));
      selected = preferred.find(id => id && names?.includes(id)) ?? rankLocalModelsForCoding(chat, 0)[0]?.name;
    }
  } catch {
    // Refused, unreachable or malformed: no positive claim about availability.
  }
  if (requested) {
    const listed = names?.some(id => provider === 'ollama'
      ? id.toLowerCase() === requested.toLowerCase() : id === requested);
    const warning = !names ? t('models.unverified', { requested, baseURL })
      : !listed ? t('models.notInstalled', { requested, provider }) : undefined;
    return { baseURL, model: requested, warning };
  }
  if (selected) return { baseURL, model: selected };
  const problem = !names ? t('models.unreachable', { provider, baseURL })
    : !names.length ? t('models.noModels', { baseURL })
      : t('models.noSuitable');
  return { baseURL, warning: t('models.retryUse', { problem, provider }) };
}
