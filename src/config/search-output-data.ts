/**
 * Output limits of the `search` tool: existing search ceiling plus the TOML
 * configuration manager's `tool_config.search.settings` (user/project/profile).
 * Invalid settings are ignored as a whole; the existing defaults are validated
 * strictly. Reload the configuration manager after editing the TOML file.
 *
 * - pageSize: result lines per page when the caller gives no `max_results`
 * - excerptMaxChars: characters of a matched line shown as an excerpt
 * - fileNameLimit: file names enumerated for a name search (a real ceiling, announced when reached)
 */
import { logger } from '../utils/logger.js';
import { getConfigManager } from './toml-config.js';
import { SEARCH_CONFIG } from './constants.js';

export interface SearchOutputConfig {
  pageSize: number;
  excerptMaxChars: number;
  fileNameLimit: number;
}

const KEYS: readonly (keyof SearchOutputConfig)[] = ['pageSize', 'excerptMaxChars', 'fileNameLimit'];

function parse(value: unknown, label: string, partial: boolean): Partial<SearchOutputConfig> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label}: object expected`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(KEYS as readonly string[]).includes(key)) throw new Error(`${label}: unknown key "${key}"`);
  }
  const out: Partial<SearchOutputConfig> = {};
  for (const key of KEYS) {
    const v = record[key];
    if (v === undefined) {
      if (!partial) throw new Error(`${label}: "${key}" missing`);
      continue;
    }
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) {
      throw new Error(`${label}: "${key}" must be a positive integer`);
    }
    out[key] = v;
  }
  return out;
}

export function loadSearchOutputConfig(): SearchOutputConfig {
  // Reuse the existing search limit rather than adding independent defaults.
  // The TOML settings can tune display and enumeration separately.
  const base = parse({
    pageSize: SEARCH_CONFIG.MAX_RESULTS,
    excerptMaxChars: SEARCH_CONFIG.MAX_RESULTS,
    fileNameLimit: SEARCH_CONFIG.MAX_RESULTS,
  }, 'SEARCH_CONFIG.MAX_RESULTS', false) as SearchOutputConfig;
  const manager = getConfigManager();
  // The historical TOML parser flattens sections deeper than two components;
  // applied profiles already expose the nested form. Both come from the same
  // manager, with the active profile taking precedence.
  const settings = manager.getToolConfig('search')?.settings
    ?? manager.getToolConfig('search.settings');
  if (settings === undefined) return base;
  try {
    return { ...base, ...parse(settings, 'tool_config.search.settings', true) };
  } catch (error) {
    logger.warn(`Search output settings ignored: ${(error as Error).message}`);
    return base;
  }
}
