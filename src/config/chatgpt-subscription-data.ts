/** Offline routing policy; no settings, auth or provider dependency. */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';
import bundled from './data/chatgpt-subscription.json' with { type: 'json' };

export interface SubscriptionRules {
  exact: string[];
  prefixes: string[];
  contains: string[];
}
export interface ChatGptSubscriptionData {
  include: SubscriptionRules;
  exclude: SubscriptionRules;
}

function object(value: unknown, keys: string[], where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid subscription policy: ${where} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`Unknown subscription policy field: ${where}.${key}`);
  }
  return value as Record<string, unknown>;
}

export function parseChatGptSubscriptionData(value: unknown): ChatGptSubscriptionData {
  const root = object(value, ['include', 'exclude', 'note'], 'root');
  if (root.note !== undefined && (typeof root.note !== 'string' || !root.note.trim())) {
    throw new Error('Invalid subscription policy: note');
  }
  function rules(value: unknown, where: string): SubscriptionRules {
    const row = object(value, ['exact', 'prefixes', 'contains'], where);
    function list(key: string): string[] {
      const values = row[key];
      if (!Array.isArray(values) || !values.every(v => typeof v === 'string' && v.trim())) {
        throw new Error(`Invalid subscription policy: ${where}.${key}`);
      }
      return values.map((v: string) => v.trim().toLowerCase());
    }
    return { exact: list('exact'), prefixes: list('prefixes'), contains: list('contains') };
  }
  return { include: rules(root.include, 'include'), exclude: rules(root.exclude, 'exclude') };
}

/** A valid overlay replaces the whole policy, so removing a shipped model is possible. */
export function loadChatGptSubscriptionData(env: NodeJS.ProcessEnv = process.env): ChatGptSubscriptionData {
  const defaults = parseChatGptSubscriptionData(bundled);
  const home = env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir();
  const file = join(home, '.codebuddy', 'models', 'chatgpt-subscription.json');
  try {
    return parseChatGptSubscriptionData(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    if (!isMissingConfigFile(file, error)) {
      logger.warn(`ChatGPT subscription overlay ignored: ${file} (${(error as Error).message})`);
    }
    return defaults;
  }
}

/** Loaded once per process, like the capability table. Restart after editing JSON. */
export const CHATGPT_SUBSCRIPTION_DATA = loadChatGptSubscriptionData();
