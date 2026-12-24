/**
 * Claude models offered by Cowork, from the catalogue shared with the CLI
 * (`src/config/data/provider-models.json`).
 *
 * Fallback list, not a contract: `GET https://api.anthropic.com/v1/models` is the
 * source of truth.
 * The default model of a profile is the user's own setting (`profiles.anthropic.model`);
 * `ANTHROPIC_MODEL` overrides the built-in fallback in the main process.
 */
import providerModels from '../../../src/config/data/provider-models.json';

export const ANTHROPIC_MODELS: readonly string[] = providerModels.anthropic.models;

export const ANTHROPIC_DEFAULT_MODEL: string = providerModels.anthropic.defaultModel;

/** Built-in default, overridable by `ANTHROPIC_MODEL` where `process` exists (main process, tests). */
export function anthropicDefaultModel(): string {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  return env?.ANTHROPIC_MODEL?.trim() || ANTHROPIC_DEFAULT_MODEL;
}
