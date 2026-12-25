import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';
import bundled from './data/fallbacks.json' with { type: 'json' };
import shippedProviderModels from './data/provider-models.json' with { type: 'json' };
import { loadProviderModelData, overlayStamp, type ProviderModelData } from './provider-model-data.js';

/**
 * The default model of a provider is written once, in `provider-models.json`
 * (user overlay included). The names below are views of it, kept because the
 * code reads them and because an overlay of `fallbacks.json` may still set them.
 *
 * `fallbacks.json` only holds the functions whose default has always been another
 * model. A default the user sets for the provider comes before them.
 */
function providerDefaults(env: NodeJS.ProcessEnv) {
  const models = loadProviderModelData(env);
  const of = (provider: keyof ProviderModelData, own?: string): string => {
    const current = models[provider].defaultModel;
    return own !== undefined && current === shippedProviderModels[provider].defaultModel ? own : current;
  };
  const { defaults, onboarding, peerChatDefaults: peers, serverModels, ollamaPluginDefault } = bundled;
  return {
    defaults: {
      xai: of('grok'),
      openai: of('openai'),
      anthropic: of('anthropic'),
      google: of('gemini'),
      ollama: of('ollama', defaults.ollama),
      lmstudio: of('lmstudio'),
      deepseek: of('deepseek'),
      mistral: of('mistral', defaults.mistral),
    },
    ollamaPluginDefault: of('ollama', ollamaPluginDefault),
    onboarding: {
      grok: of('grok', onboarding.grok),
      gemini: of('gemini'),
      openrouter: of('openrouter', onboarding.openrouter),
    },
    serverModels: { ...serverModels, ollama: of('ollama', serverModels.ollama) },
    additionalProviderModels: {
      mistral: { defaultModel: models.mistral.defaultModel, models: models.mistral.models },
      ...bundled.additionalProviderModels,
    },
    peerChatDefaults: {
      ollama: of('ollama', peers.ollama),
      lmstudio: of('lmstudio'),
      'chatgpt-oauth': of('chatgpt', peers['chatgpt-oauth']),
      // The Gemini CLI is not a provider of the catalogue: its default stays here.
      'gemini-cli': peers['gemini-cli'],
      'agy-cli': of('agy-cli'),
      lemonade: of('lemonade'),
      openrouter: of('openrouter'),
      grok: of('grok', peers.grok),
      mistral: of('mistral', peers.mistral),
      gemini: of('gemini'),
      openai: of('openai'),
    },
  };
}

type FallbackData = Omit<typeof bundled, keyof ReturnType<typeof providerDefaults>> & ReturnType<typeof providerDefaults>
  & Pick<typeof bundled, 'additionalProviderModels'>;

function shippedData(env: NodeJS.ProcessEnv): FallbackData {
  return { ...structuredClone(bundled), ...providerDefaults(env) };
}

function merge(base: unknown, update: unknown, key: string): unknown {
  if (typeof base === 'string') {
    if (typeof update !== 'string' || !update.trim())
      throw new Error(`Invalid model data entry: ${key}`);
    return update;
  }
  if (Array.isArray(base)) {
    if (
      !Array.isArray(update) ||
      !update.length ||
      update.some((value) => typeof value !== 'string' || !value.trim())
    ) {
      throw new Error(`Invalid model data list: ${key}`);
    }
    return update.slice();
  }
  if (
    !base ||
    typeof base !== 'object' ||
    !update ||
    typeof update !== 'object' ||
    Array.isArray(update)
  ) {
    throw new Error(`Invalid model data section: ${key}`);
  }
  const result: Record<string, unknown> = { ...base };
  for (const [name, value] of Object.entries(update)) {
    if (!Object.hasOwn(result, name)) throw new Error(`Unknown model data entry: ${key}.${name}`);
    result[name] = merge(result[name], value, `${key}.${name}`);
  }
  return result;
}

interface FallbackCache {
  key: string;
  data: FallbackData;
  warned: boolean;
}

let fallbackCache: FallbackCache | undefined;

/**
 * A view that re-reads `read` on every property access. Copies taken with
 * object spread still freeze the value at that moment.
 */
/** Array view whose contents are copied into the target before each trap, so `Array.isArray` and `length` stay valid. */
export function liveArray(read: () => readonly string[]): readonly string[] {
  const target: string[] = [];
  const sync = (): void => {
    const current = read();
    target.length = 0;
    target.push(...current);
  };
  return new Proxy(target, {
    get(_target, property) {
      sync();
      const value: unknown = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    has(_target, property) {
      sync();
      return Reflect.has(target, property);
    },
    ownKeys() {
      sync();
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(_target, property) {
      sync();
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
  });
}

export function liveView<T extends object>(read: () => T): T {
  return new Proxy({} as T, {
    get(_target, property) {
      const current = read();
      const value: unknown = Reflect.get(current, property);
      return typeof value === 'function' ? value.bind(current) : value;
    },
    has(_target, property) {
      return Reflect.has(read(), property);
    },
    ownKeys() {
      return Reflect.ownKeys(read());
    },
    getOwnPropertyDescriptor(_target, property) {
      const descriptor = Reflect.getOwnPropertyDescriptor(read(), property);
      if (!descriptor) return undefined;
      return { ...descriptor, configurable: true };
    },
  });
}

/**
 * Load the bundled last-resort defaults and an optional per-user partial overlay.
 * Cached by home and file stamp, so a `CODEBUDDY_HOME` or overlay written after
 * import is picked up on the next read. An invalid overlay is ignored as a whole
 * with one warning per file version, instead of stopping the CLI.
 */
export function loadFallbackData(env: NodeJS.ProcessEnv = process.env): FallbackData {
  const home = env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir();
  const path = join(home, '.codebuddy', 'models', 'fallbacks.json');
  const providerModels = join(home, '.codebuddy', 'models', 'provider-models.json');
  const key = `${home}\0${overlayStamp(path)}\0${overlayStamp(providerModels)}`;
  if (fallbackCache?.key === key) return structuredClone(fallbackCache.data);

  try {
    let content: string;
    try {
      content = readFileSync(path, 'utf8');
    } catch (error) {
      if (isMissingConfigFile(path, error)) {
        const data = shippedData(env);
        fallbackCache = { key, data, warned: false };
        return structuredClone(data);
      }
      throw error;
    }
    const data = structuredClone(merge(shippedData(env), JSON.parse(content), 'fallbacks')) as FallbackData;
    fallbackCache = { key, data, warned: false };
    return structuredClone(data);
  } catch (error) {
    if (fallbackCache?.key !== key || !fallbackCache.warned) {
      logger.warn(`Model fallbacks overlay ignored: ${path} (${(error as Error).message})`);
    }
    const data = shippedData(env);
    fallbackCache = { key, data, warned: true };
    return structuredClone(data);
  }
}
