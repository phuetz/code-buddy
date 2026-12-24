/** Offline xAI subscription host. No settings, auth or provider dependency. */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';
import bundled from './data/xai-subscription.json' with { type: 'json' };

export interface XaiSubscriptionData {
  baseUrl: string;
}

function object(value: unknown, keys: string[], where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid xAI subscription policy: ${where} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`Unknown xAI subscription policy field: ${where}.${key}`);
  }
  return value as Record<string, unknown>;
}

/** A https origin without credentials, query or fragment. A trailing slash is stripped. */
export function parseXaiSubscriptionData(value: unknown): XaiSubscriptionData {
  const root = object(value, ['note', 'baseUrl'], 'root');
  if (root.note !== undefined && (typeof root.note !== 'string' || !root.note.trim())) {
    throw new Error('Invalid xAI subscription policy: note');
  }
  if (typeof root.baseUrl !== 'string') {
    throw new Error('Invalid xAI subscription policy: baseUrl');
  }
  let parsed: URL;
  try {
    parsed = new URL(root.baseUrl.trim());
  } catch {
    throw new Error('Invalid xAI subscription policy: baseUrl');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Invalid xAI subscription policy: baseUrl must use https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid xAI subscription policy: baseUrl must not contain credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Invalid xAI subscription policy: baseUrl must not include a query or fragment');
  }
  return { baseUrl: parsed.toString().replace(/\/$/, '') };
}

/** A valid overlay replaces the whole policy. An invalid one is ignored. */
export function loadXaiSubscriptionData(env: NodeJS.ProcessEnv = process.env): XaiSubscriptionData {
  const defaults = parseXaiSubscriptionData(bundled);
  const home = env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir();
  const file = join(home, '.codebuddy', 'models', 'xai-subscription.json');
  try {
    return parseXaiSubscriptionData(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    if (!isMissingConfigFile(file, error)) {
      logger.warn(`xAI subscription overlay ignored: ${file} (${(error as Error).message})`);
    }
    return defaults;
  }
}

/** Loaded once per process, like the capability table. Restart after editing JSON. */
export const XAI_SUBSCRIPTION_BASE_URL = loadXaiSubscriptionData().baseUrl;
