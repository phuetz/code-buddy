import { t } from '../i18n/index.js';
/** Synchronous role selection. No network or configuration writes. */
import { logger } from '../utils/logger.js';
import { getOllamaV1BaseUrl } from '../utils/ollama-url.js';
import { findRuntimeProvider, normalizeProviderBaseURL } from '../providers/provider-catalog.js';
import { canonicalModelProvider, isConversationalModel, readModelsCache, type DiscoveredModel } from './model-discovery-cache.js';
import { MODEL_DEFAULTS, ROLE_COMPATIBILITY_FALLBACKS, MODEL_ROLE_NAMES, type ModelRole, type ProviderKey } from './model-fallbacks.js';
import {
  aliasMap, assertUserCatalogue, builtinCatalogueEntries, canonicalModelId, mergeCatalogue,
  resolveRole, selectableProfile, type CatalogueDocument,
} from './model-catalogue.js';

export { MODEL_ROLE_NAMES, type ModelRole } from './model-fallbacks.js';
const ROLE_ALIASES: Record<string, ModelRole> = {
  principal: 'primary', rapide: 'fast', compagnon: 'companion', raisonnement: 'reasoning',
};
const PROVIDER_MODEL_ENV: Record<string, string[]> = {
  grok: ['GROK_MODEL'], openai: ['OPENAI_MODEL'], anthropic: ['ANTHROPIC_MODEL', 'CLAUDE_MODEL'], gemini: ['GEMINI_MODEL'],
};
export interface ModelRoleOptions {
  provider?: string;
  baseURL?: string;
  explicit?: string;
  /** Session fast role: explicit choices only, never infer speed from a catalogue listing. */
  configuredOnly?: boolean;
  env?: NodeJS.ProcessEnv;
  document?: CatalogueDocument | null;
  profile?: string;
  warn?: (message: string) => void;
}
export interface ModelRoleDecision {
  model: string;
  provider: string;
  source: 'explicit' | 'env' | 'catalogue' | 'discovered' | 'fallback';
}

export function modelRoleName(role: string): ModelRole {
  const key = ROLE_ALIASES[role] ?? role;
  if (!MODEL_ROLE_NAMES.includes(key as ModelRole)) throw new Error(t('models.roleUnknown', { role }));
  return key as ModelRole;
}

export function modelProviderEndpoint(provider: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const key = canonicalModelProvider(provider);
  if (key === 'ollama') return getOllamaV1BaseUrl(env);
  const entry = findRuntimeProvider(key);
  const configured = entry?.baseUrlEnvKeys.map(name => env[name]?.trim()).find(Boolean);
  return entry && configured ? normalizeProviderBaseURL(configured, entry) : entry?.defaultBaseURL;
}

export function resolveModelRole(role: string, options: ModelRoleOptions = {}): ModelRoleDecision {
  const name = modelRoleName(role);
  const env = options.env ?? process.env;
  const provider = canonicalModelProvider(options.provider ?? env.CODEBUDDY_PROVIDER ?? 'grok');
  const fallbackProvider = ({ grok: 'xai', gemini: 'google', chatgpt: 'openai' } as Record<string, string>)[provider] ?? provider;
  const legacy = ROLE_COMPATIBILITY_FALLBACKS[name as keyof typeof ROLE_COMPATIBILITY_FALLBACKS];
  const fallback = (legacy?.provider === provider ? legacy.model : undefined)
    ?? MODEL_DEFAULTS[fallbackProvider as ProviderKey]
    ?? findRuntimeProvider(provider)?.defaultModel ?? MODEL_DEFAULTS.xai;
  const make = (model: string, source: ModelRoleDecision['source']): ModelRoleDecision => ({ model, provider, source });
  if (!options.configuredOnly && env.CODEBUDDY_DYNAMIC_MODELS !== 'true') return make(options.explicit?.trim() || fallback, options.explicit?.trim() ? 'explicit' : 'fallback');

  const baseURL = options.baseURL ?? modelProviderEndpoint(provider, env);
  const warn = options.warn ?? ((message: string) => logger.warn(message));
  const cache = baseURL && !options.configuredOnly ? readModelsCache(provider, baseURL, env, { warn }) : null;
  const discovered = cache?.models ?? [];
  const checked = (model: string, source: ModelRoleDecision['source']): ModelRoleDecision => {
    if (cache && !discovered.some(candidate => candidate.id === model)) {
      const candidates = [...discovered].sort((a, b) => {
        const prefix = (id: string) => { let i = 0; while (id[i] && id[i] === model[i]) i++; return i; };
        return prefix(b.id) - prefix(a.id) || a.id.localeCompare(b.id);
      }).slice(0, 5).map(candidate => candidate.id).join(', ') || '(' + t('models.none') + ')';
      warn(t('models.notListed', { model, candidates }));
    }
    return make(model, source);
  };
  if (options.explicit?.trim()) return checked(options.explicit.trim(), 'explicit');
  const useGlobal = name !== 'primary' || provider === canonicalModelProvider(env.CODEBUDDY_PROVIDER ?? 'grok');
  const providerModel = (PROVIDER_MODEL_ENV[provider] ?? [`${provider.toUpperCase()}_MODEL`])
    .map(key => env[key]?.trim()).find(Boolean);
  const envModel = (useGlobal ? env[`CODEBUDDY_MODEL_${name.toUpperCase()}`]?.trim()
    || (name === 'primary' ? env.CODEBUDDY_MODEL?.trim() : undefined) : undefined)
    || (name === 'primary' ? providerModel : undefined);
  if (envModel) return checked(envModel, 'env');
  const document = options.document === undefined ? assertUserCatalogue(env, true) : options.document;
  const profileName = options.profile ?? env.CODEBUDDY_PROFILE;
  const profile = profileName ? selectableProfile(document, profileName) : undefined;
  if (profileName && !profile) throw new Error(t('models.roleProfile', { profileName }));
  const configured = useGlobal && document && ((name === 'primary' ? profile?.activeModel : profile?.roles?.[name])
    ?? (name === 'primary' ? resolveRole(document) : document.roles[name]));
  if (configured && document) {
    const aliases = aliasMap(document);
    let id = configured;
    const seen = new Set<string>();
    while (aliases.has(id.toLowerCase())) {
      if (seen.has(id.toLowerCase())) throw new Error(t('models.roleCycle', { configured }));
      seen.add(id.toLowerCase());
      const alias = aliases.get(id.toLowerCase())!;
      if (alias.provider && canonicalModelProvider(alias.provider) !== provider) {
        throw new Error(t('models.roleMismatch', { name, target: alias.provider, provider }));
      }
      id = alias.model;
    }
    const entries = mergeCatalogue(builtinCatalogueEntries(), document);
    const entry = entries[id];
    return checked(entry ? canonicalModelId(entry) : id, 'catalogue');
  }
  const eligible = discovered.filter(model => eligibleForRole(name, model));
  // Stable natural order; role capabilities take precedence. No vendor/version guesses.
  eligible.sort((a, b) => Number(b.fast === true && name === 'fast') - Number(a.fast === true && name === 'fast')
    || Number(b.chat === true) - Number(a.chat === true)
    || b.id.localeCompare(a.id, 'en', { numeric: true }));
  return eligible[0] ? make(eligible[0].id, 'discovered') : make(fallback, 'fallback');
}

function eligibleForRole(role: ModelRole, model: DiscoveredModel): boolean {
  if (!isConversationalModel(model)) return false;
  if (role === 'vision') return model.vision === true;
  // /models and /api/tags do not prove video support. Configure this role explicitly.
  if (role === 'video') return false;
  if (role === 'reasoning') return model.reasoning === true;
  return true;
}
