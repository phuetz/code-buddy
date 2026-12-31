/**
 * Model lists and defaults of Cowork, from the data files of the core: the
 * catalogue shared with the CLI, plus what only this interface shows (labels,
 * extra choices). No model name is written in `cowork/src`.
 *
 * These are lists of choices. A model saved by the user is never replaced: an id
 * absent from a list stays selected as a custom model.
 */
import coworkModels from '../../../src/config/data/cowork-models.json';
import limits from '../../../src/config/data/model-limits.json';
import fallbacks from '../../../src/config/data/fallbacks.json';
import providerModels from '../../../src/config/data/provider-models.json';

export interface ModelChoice {
  id: string;
  name: string;
}

type CatalogueProvider = keyof typeof providerModels;

const extraModels: Record<string, readonly string[]> = coworkModels.extraModels;
const ownDefaults: Partial<Record<string, string>> = coworkModels.defaults;
const setupExamples: Partial<Record<string, string>> = coworkModels.setupExamples;
const labels: Record<string, Record<string, string>> = coworkModels.labels;

function choice(provider: string, id: string): ModelChoice {
  return { id, name: labels[provider]?.[id] ?? id };
}

/** Default model of a provider: the one the CLI uses, unless this interface has always had its own. */
export function defaultModelOf(provider: CatalogueProvider): string {
  return ownDefaults[provider] ?? providerModels[provider].defaultModel;
}

/** Model shown as an example in the setup guide of a provider. */
export function setupExampleOf(provider: CatalogueProvider): string {
  return setupExamples[provider] ?? defaultModelOf(provider);
}

/** Choices of a provider, its default first. */
export function modelChoices(provider: CatalogueProvider): ModelChoice[] {
  const ids = [defaultModelOf(provider), ...providerModels[provider].models, ...(extraModels[provider] ?? [])];
  return [...new Set(ids)].map((id) => choice(provider, id));
}

/** Suggestions for a custom endpoint, whose real models are unknown. */
export function customEndpointChoices(): ModelChoice[] {
  return (extraModels.custom ?? []).map((id) => choice('custom', id));
}

/** Ids looked up in the pi-ai registry to complete a preset. */
export function registryPicks(provider: CatalogueProvider): string[] {
  return modelChoices(provider)
    .map((model) => model.id)
    .filter((id) => id !== 'openrouter/free' && !id.endsWith(':free'));
}

/** Examples shown in an empty model field. */
export function exampleModels(provider: CatalogueProvider, count = 3): string {
  return modelChoices(provider).slice(0, count).map((model) => model.id).join(', ');
}

/** Local model of the autonomy daemon and of the live launcher. */
export const AUTONOMY_LOCAL_MODEL: string = fallbacks.autonomyDefaults.localModel;

/** Vision models suggested for screen grounding. */
export const VISION_SUGGESTIONS: readonly string[] = coworkModels.visionSuggestions;

/** Limits used when nothing describes a model: the same as the engine. */
export const UNKNOWN_MODEL = limits.unknownModel;

/** Budget of a conversation whose model is not known yet. */
export const CONVERSATION_WINDOW: number = limits.conversationWindow;
