/** Client transport defaults, validated before use; optional per-user partial overlay. */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizeBaseURL, normalizeLocalV1BaseURL } from '../utils/base-url.js';
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';
import bundled from './data/client-runtime.json' with { type: 'json' };

type ClientRuntime = typeof bundled;

function mergeValidated(base: unknown, update: unknown, key: string): unknown {
  if (typeof base === 'string') {
    if (typeof update !== 'string' || !update.trim()) throw new Error(`Invalid client runtime string: ${key}`);
    return update;
  }
  if (typeof base === 'number') {
    if (typeof update !== 'number' || !Number.isFinite(update) || update < 0
      || (Number.isInteger(base) && (!Number.isInteger(update) || update === 0))) {
      throw new Error(`Invalid client runtime number: ${key}`);
    }
    return update;
  }
  if (Array.isArray(base)) {
    if (!Array.isArray(update) || !update.length) throw new Error(`Invalid client runtime list: ${key}`);
    return update.map((item, index) => mergeValidated(base[0], item, `${key}.${index}`));
  }
  if (!base || typeof base !== 'object' || !update || typeof update !== 'object' || Array.isArray(update)) {
    throw new Error(`Invalid client runtime section: ${key}`);
  }
  const result = { ...base } as Record<string, unknown>;
  for (const [name, value] of Object.entries(update)) {
    if (!Object.hasOwn(result, name)) throw new Error(`Unknown client runtime key: ${key}.${name}`);
    result[name] = mergeValidated(result[name], value, `${key}.${name}`);
  }
  return result;
}

export function parseClientRuntime(overlay: unknown = {}): ClientRuntime {
  const config = mergeValidated(bundled, overlay, 'client-runtime') as ClientRuntime;
  normalizeBaseURL(config.endpoints.lmStudio);
  for (const pattern of [config.endpoints.geminiPath, config.endpoints.chatgptPath, config.endpoints.localPortPattern, ...config.agentDefaults.hostedModelPatterns]) {
    new RegExp(pattern);
  }
  for (const endpoint of [config.endpoints.chatgpt, config.endpoints.geminiCli, config.endpoints.agyCli, config.endpoints.claudeCli]) {
    new URL(endpoint);
  }
  for (const template of [config.endpoints.generate, config.endpoints.stream]) {
    if (!template.startsWith('/') || !template.includes('{model}')) throw new Error('Invalid model endpoint template');
  }
  const policy = config.advisorProcess;
  if (!['SIGTERM', 'SIGINT'].includes(policy.stopSignal) || policy.forceSignal !== 'SIGKILL') {
    throw new Error('Invalid advisor process termination signals');
  }
  for (const ms of [policy.timeoutMs, policy.agyGraceMs, policy.claudeGraceMs]) {
    if (ms > 2 ** 31 - 1) throw new Error('Advisor process timer exceeds the Node timer range');
  }
  return config;
}

export function loadClientRuntime(env: NodeJS.ProcessEnv = process.env): ClientRuntime {
  const defaults = parseClientRuntime(bundled);
  const home = defaults.locations.homeEnv.map(name => env[name]?.trim()).find(Boolean) ?? homedir();
  const file = join(home, ...defaults.locations.directory, defaults.locations.filename);
  let overlay: unknown;
  try {
    overlay = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (isMissingConfigFile(file, error)) return defaults;
    logger.warn(`Client runtime overlay ignored: ${file} (${(error as Error).message})`);
    return defaults;
  }
  return parseClientRuntime(overlay);
}

export const CLIENT_RUNTIME = loadClientRuntime();

export function getFleetLmStudioBaseURL(env: NodeJS.ProcessEnv): string {
  return normalizeLocalV1BaseURL(env.LM_STUDIO_BASE_URL?.trim() || CLIENT_RUNTIME.endpoints.lmStudio);
}
