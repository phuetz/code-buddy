import { loadProviderModelData } from './provider-model-data.js';

/**
 * Default model for the xAI subscription login (probe and runtime).
 * `GROK_MODEL` wins; otherwise the value is `xai-oauth.defaultModel`
 * in `src/config/data/provider-models.json` (user overlay included).
 */
export function xaiOauthDefaultModel(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.GROK_MODEL?.trim();
  if (override) return override;
  return loadProviderModelData(env)['xai-oauth'].defaultModel;
}
