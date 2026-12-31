import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';
import bundled from './data/provider-models.json' with { type: 'json' };

export type ProviderModelData = typeof bundled;

const text = z.string().refine(value => value.trim().length > 0);
const provider = z.object({
  defaultModel: text,
  models: z.array(text).nonempty(),
});
const ollama = provider.extend({
  contextWindows: z.record(text, z.number().int().positive()),
});
const groq = provider.extend({
  knownModels: z.record(text, z.object({
    name: text,
    contextWindow: z.number().int().positive(),
  }).strict()),
});
const bedrock = provider.extend({
  preferredFamily: text,
  foundationModels: z.array(z.object({
    id: text,
    name: text,
    contextWindow: z.number().int().positive(),
    description: text,
    capabilities: z.array(text),
  }).strict()).nonempty(),
});
const genericOverlay = provider.partial().strict();
const ollamaOverlay = ollama.partial().strict();
const groqOverlay = groq.partial().strict();
const bedrockOverlay = bedrock.partial().strict();

/** Identity of an overlay file: a new version is read (and warned about) once. */
export function overlayStamp(path: string): string {
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch (error) {
    return isMissingConfigFile(path, error) ? 'absent' : 'unreadable';
  }
}

let cache: { key: string; data: ProviderModelData } | undefined;

/** Shipped catalogue with an optional, validated per-user overlay, read once per version of the file. */
export function loadProviderModelData(env: NodeJS.ProcessEnv = process.env): ProviderModelData {
  const home = env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir();
  const path = join(home, '.codebuddy', 'models', 'provider-models.json');
  const key = `${path}\0${overlayStamp(path)}`;
  if (cache?.key !== key) cache = { key, data: readProviderModelData(path) };
  return structuredClone(cache.data);
}

function readProviderModelData(path: string): ProviderModelData {
  const result = structuredClone(bundled);
  try {
    let content: string;
    try {
      content = readFileSync(path, 'utf8');
    } catch (error) {
      if (isMissingConfigFile(path, error)) return result;
      throw error;
    }
    const overlay: unknown = JSON.parse(content);
    if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) throw new Error('Invalid provider models section');
    for (const [id, value] of Object.entries(overlay)) {
      if (!Object.hasOwn(result, id)) throw new Error(`Unknown provider: ${id}`);
      if (id === 'ollama') {
        const patch = ollamaOverlay.parse(value);
        result.ollama = {
          ...result.ollama,
          ...patch,
          contextWindows: { ...result.ollama.contextWindows, ...patch.contextWindows },
        };
      } else if (id === 'groq') {
        const patch = groqOverlay.parse(value);
        result.groq = {
          ...result.groq,
          ...patch,
          knownModels: { ...result.groq.knownModels, ...patch.knownModels },
        };
      } else if (id === 'bedrock') {
        Object.assign(result.bedrock, bedrockOverlay.parse(value));
      } else {
        Object.assign(result[id as keyof ProviderModelData], genericOverlay.parse(value));
      }
    }
    return result;
  } catch (error) {
    logger.warn(`Provider models overlay ignored: ${path} (${(error as Error).message})`);
    return structuredClone(bundled);
  }
}

let startupModels: ProviderModelData | undefined;

/** Share the boot-time catalogue and its validation warning across consumers. */
export function getStartupProviderModels(): ProviderModelData {
  return startupModels ??= loadProviderModelData();
}
