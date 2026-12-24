/**
 * ModelCapabilityBridge — Phase 3 step 3
 *
 * Exposes model capability flags (vision, reasoning, tool calls)
 * to the renderer so UIs like ChatView can warn when a pasted
 * image is about to be sent to a non-vision model.
 *
 * Lazy-loads `src/config/model-tools.ts` via the core-loader so
 * the heavy engine deps are not pulled in at Electron startup.
 *
 * @module main/config/model-capability-bridge
 */

import type { AppConfig } from './config-store';
import { checkModelAddress } from './model-address';
import { UNKNOWN_MODEL } from '../../shared/model-data';
import { loadCoreModule } from '../utils/core-loader';

interface ExplainedConfig {
  config: ReturnType<ModelToolsModule['getModelToolConfig']>;
  sources: Record<string, string>;
  estimatedFrom?: string;
}

interface ModelToolsModule {
  explainModelToolConfig?: (model: string, baseURL?: string) => ExplainedConfig;
  getModelToolConfig: (model: string) => {
    supportsVision?: boolean;
    supportsReasoning?: boolean;
    supportsToolCalls?: boolean;
    contextWindow?: number;
    maxOutputTokens?: number;
  };
}

export interface ModelCapabilities {
  model: string;
  supportsVision: boolean;
  supportsReasoning: boolean;
  supportsToolCalls: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  /** Where the context comes from: user, provider, shipped, catalogue, estimated or fallback. */
  contextSource?: string;
  /** Relative an estimated value was taken from. */
  estimatedFrom?: string;
}

export const FALLBACK: ModelCapabilities = {
  model: '',
  ...UNKNOWN_MODEL,
};

let cachedModule: ModelToolsModule | null = null;

async function loadModule(): Promise<ModelToolsModule | null> {
  if (cachedModule) return cachedModule;
  try {
    cachedModule = await loadCoreModule<ModelToolsModule>('config/model-tools.js');
    return cachedModule;
  } catch {
    return null;
  }
}

/** Limits of a model at the address the user is connected to. */
export async function getModelCapabilities(model: string, baseURL?: string): Promise<ModelCapabilities> {
  if (!model) return { ...FALLBACK };
  const mod = await loadModule();
  if (!mod?.getModelToolConfig) {
    return { ...FALLBACK, model };
  }
  try {
    const explained = mod.explainModelToolConfig?.(model, baseURL?.trim() || undefined);
    const cfg = explained?.config ?? mod.getModelToolConfig(model);
    return {
      model,
      supportsVision: cfg.supportsVision ?? false,
      supportsReasoning: cfg.supportsReasoning ?? false,
      supportsToolCalls: cfg.supportsToolCalls ?? true,
      contextWindow: cfg.contextWindow ?? FALLBACK.contextWindow,
      maxOutputTokens: cfg.maxOutputTokens ?? FALLBACK.maxOutputTokens,
      ...(explained?.sources.contextWindow ? { contextSource: explained.sources.contextWindow } : {}),
      ...(explained?.estimatedFrom ? { estimatedFrom: explained.estimatedFrom } : {}),
    };
  } catch {
    return { ...FALLBACK, model };
  }
}

/** The registry and custom models share one address check and the core's live limits. */
export async function resolvePiLimits(model: string, baseURL: string | undefined, config: AppConfig) {
  checkModelAddress(config, baseURL);
  if (baseURL && config.provider !== 'chatgpt') {
    try {
      const runtime = await loadCoreModule<{
        primeLocalRuntimeModelConfig(options: { model: string; baseURL: string; apiKey?: string }): Promise<unknown>;
      }>('config/local-runtime-context.js');
      await runtime?.primeLocalRuntimeModelConfig({ model, baseURL, apiKey: config.apiKey });
    } catch { /* Offline discovery leaves cached facts and personal settings available. */ }
  }
  const limits = await getModelCapabilities(model, baseURL);
  return {
    contextWindow: config.contextWindow ?? limits.contextWindow,
    maxTokens: config.maxTokens ?? limits.maxOutputTokens,
  };
}
