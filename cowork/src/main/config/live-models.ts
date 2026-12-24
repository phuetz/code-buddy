/**
 * Models the provider really serves, asked by the engine (`src/config/model-choices.ts`):
 * its cache first, one read of the provider's own catalogue when it is older than an hour.
 */
import { probeKey } from './model-address';
import { API_PROVIDER_PRESETS, type SharedProviderType } from '../../shared/api-model-presets';
import { loadCoreModule } from '../utils/core-loader';
import { logWarn } from '../utils/logger';

interface CoreModelChoices {
  refreshModelChoices: (route: { apiKey: string; model: string; baseURL: string; provider?: string }) =>
    Promise<{ models: string[]; notice?: string }>;
}

export interface LiveModelsRequest {
  provider: SharedProviderType;
  apiKey?: string;
  baseUrl?: string;
}

/**
 * Empty when the provider said nothing: the caller then shows its known list. The
 * saved key is only used with the address it was saved for.
 */
export async function listLiveModels(
  request: LiveModelsRequest,
  saved: { apiKey?: string; baseUrl?: string; model?: string },
  load: () => Promise<CoreModelChoices | null> = () => loadCoreModule<CoreModelChoices>('config/model-choices.js'),
): Promise<Array<{ id: string; name: string }>> {
  const preset = API_PROVIDER_PRESETS[request.provider];
  const baseURL = request.baseUrl?.trim() || preset?.baseUrl;
  if (!baseURL) return [];
  try {
    const apiKey = probeKey(request, saved);
    if (!apiKey) return [];
    const core = await load();
    if (!core?.refreshModelChoices) return [];
    const { models } = await core.refreshModelChoices({ apiKey, model: saved.model || '-', baseURL, provider: request.provider });
    const names = new Map((preset?.models ?? []).map((model) => [model.id, model.name]));
    return models.filter((id) => id !== '-').map((id) => ({ id, name: names.get(id) ?? id }));
  } catch (error) {
    logWarn('[Config] Live model list unavailable', error instanceof Error ? error.message : String(error));
    return [];
  }
}
