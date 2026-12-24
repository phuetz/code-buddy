/**
 * Shared provider resolution for one-shot LLM CLI commands
 * (`buddy research`, `buddy flow`).
 *
 * Historically these commands resolved ONLY through the settings
 * provider + the `PROVIDERS` map (paid keys), so a machine running on
 * local Ollama (`CODEBUDDY_PROVIDER=ollama`, $0) hit the "no API key"
 * exit even though the rest of Code Buddy — including the autonomous
 * daemon — runs fine there. This resolver keeps the legacy path for
 * ambient paid-key defaults, but honors explicit local / ChatGPT
 * subscription model choices before a cloud key can hijack them. It
 * falls back to {@link detectProviderFromEnv} (ollama / chatgpt-oauth /
 * env-detected providers) when either:
 *   - `CODEBUDDY_PROVIDER` is explicitly set (operator intent wins), or
 *   - the legacy path found no key.
 */

import { isSameProvider, savedOwner, savedUserModel, UNKNOWN_SERVER } from '../config/model-owner.js';
import { rememberNamedModel } from '../config/named-models.js';
import { connectionAt, modelVariable, namedModelWarning, savedSessionModel } from '../config/session-model.js';
import { logger } from '../utils/logger.js';
import { launchConnection } from '../providers/launch-connection.js';
import { resolveModelAccess } from '../providers/model-access.js';
import { getOllamaBaseUrl } from '../utils/ollama-url.js';
import { resolveOnboardedLocalProvider } from '../utils/onboarded-local-provider.js';
import { getSettingsManager } from '../utils/settings-manager.js';
import { detectProviderFromEnv, type DetectedProvider } from '../utils/provider-detector.js';
import { inferProvider } from '../config/resolve-model.js';
import { hasCodexCredentials } from '../providers/codex-oauth.js';
import {
  CHATGPT_OAUTH_DEFAULT_MODEL,
  isChatGptSubscriptionModel,
  normalizeChatGptOAuthModel,
} from '../providers/chatgpt-models.js';
import { findRuntimeProvider, resolveProviderFromCatalog, savedProviderAddress } from '../providers/provider-catalog.js';
import { FIRST_PARTY_PROVIDERS, mayBeChatGptModel, OLLAMA_SIZE_TAG, OPEN_MODEL_HOSTS } from '../providers/model-provider-compat.js';
import { PROVIDERS, resolveProviderCommandKey } from './provider.js';

export interface ResolvedCommandProvider {
  apiKey: string;
  baseURL?: string;
  model?: string;
  /** Human-readable provider name for progress output. */
  providerLabel: string;
}

/**
 * The connection of a command that starts no session: what this launch names
 * (`--base-url`, `-k`, `--profile`, an alias, `config.toml`), else what is found
 * on the machine. The same decision as a session, `resolveModelAccess`.
 */
export function resolveCommandProvider(
  options: { explicitModel?: string } = {},
): ResolvedCommandProvider | null {
  const asked = launchConnection(options.explicitModel);
  rememberNamedModel(asked.model);
  const found = findCommandProvider({ explicitModel: asked.model });
  const access = resolveModelAccess({ ...asked, found: found && { ...found, provider: found.providerLabel } });
  if (!access.apiKey) {
    if (access.refusal) logger.error(access.refusal);
    return null;
  }
  const isFound = found !== null && access.apiKey === found.apiKey && access.baseURL === found.baseURL;
  if (isFound) {
    warnAboutNamed(asked.model, found.providerLabel, found.baseURL);
    return found;
  }
  // Known by its name, else by its address. Its variable, the model saved for it, then its default, as in a session.
  const provider = findRuntimeProvider(access.provider)?.id ?? connectionAt(access.baseURL);
  warnAboutNamed(asked.model, provider, access.baseURL);
  const own = asked.model || modelVariable(provider) || savedSessionModel(provider).settingsModel;
  return {
    apiKey: access.apiKey,
    baseURL: access.baseURL,
    // A server that nobody knows has no default: without a choice, the model of the connection found here.
    model: own || (provider === UNKNOWN_SERVER ? found?.model || getSettingsManager().getCurrentModel() : findRuntimeProvider(provider)?.defaultModel),
    providerLabel: provider,
  };
}

const warned = new Set<string>();
/** One line per name: a command may resolve its connection several times. */
function warnAboutNamed(model: string | undefined, provider: string, baseURL: string | undefined): void {
  const warning = model && namedModelWarning(model, provider, baseURL);
  if (!warning || warned.has(warning)) return;
  warned.add(warning);
  logger.warn(warning);
}

function findCommandProvider(
  options: { explicitModel?: string } = {},
): ResolvedCommandProvider | null {
  const settings = getSettingsManager().loadUserSettings({ preserveMissingModelFields: true });
  const explicitModel = options.explicitModel?.trim();
  const hasExplicitModel = Boolean(explicitModel);
  /** Same order as a session: the model named here, the variable, the saved one of this provider. */
  const modelFor = (provider: string) => explicitModel || modelVariable(provider) || savedSessionModel(provider).settingsModel;
  const connect = ({ provider, apiKey, baseURL, defaultModel }: Pick<DetectedProvider, 'provider' | 'apiKey' | 'baseURL' | 'defaultModel'>): ResolvedCommandProvider => ({
    apiKey, baseURL, providerLabel: provider,
    // What was chosen is sent as it is; only a default inherited from elsewhere is corrected.
    model: reconcileModelForBackend(modelFor(provider) || defaultModel, baseURL, defaultModel, Boolean(modelFor(provider))),
  });
  /**
   * A saved model whose name alone chooses the connection: the first one that has no
   * owner, or the one of the saved connection. The model of another one says nothing here.
   */
  const owner = savedOwner(settings);
  const lead = [getSettingsManager().getProjectModel(), savedUserModel(settings)]
    .find(choice => choice && (!choice.provider || isSameProvider(choice.provider, owner)));
  const routedModel = (provider: string) => explicitModel
    || (lead && (!lead.provider || isSameProvider(lead.provider, provider)) ? lead.model : undefined);
  /** Once there, the model kept for this provider comes before the one that led to it. */
  const withOwnModel = (found: ResolvedCommandProvider) => ({ ...found, model: (!hasExplicitModel && modelFor(found.providerLabel)) || found.model });
  const entry = findRuntimeProvider(settings.provider);
  const requested = findRuntimeProvider(process.env.CODEBUDDY_PROVIDER);
  // A subscription model named for this command goes to its login, even with a local runtime saved.
  const subscription = requested ? null : resolveExplicitChatGptModel(options.explicitModel);
  if (subscription) return subscription;
  if (entry?.authMode === 'local' && (!requested || requested.id === entry.id)
    && !entry.baseUrlEnvKeys.some(key => process.env[key]?.trim())) {
    const local = resolveOnboardedLocalProvider({
      ...settings, baseURL: savedProviderAddress(settings.provider, settings.baseURL),
    }, { ...process.env });
    if (local) return connect(local);
  }
  if (process.env.CODEBUDDY_PROVIDER) {
    const detected = detectProviderFromEnv();
    if (detected) return connect(detected);
  }

  const explicitLocal = resolveExplicitOllamaModel(routedModel('ollama'), owner);
  if (explicitLocal) return withOwnModel(explicitLocal);

  const explicitChatGpt = resolveExplicitChatGptModel(routedModel('chatgpt'));
  if (explicitChatGpt) return withOwnModel(explicitChatGpt);

  const currentProviderKey = settings.provider || 'grok';
  const providerInfoKey = resolveProviderCommandKey(currentProviderKey) || currentProviderKey;
  const providerInfo = PROVIDERS[providerInfoKey];

  if (providerInfo) {
    const configuredProvider = resolveProviderFromCatalog({
      providerOverride: providerInfo.providerId,
      hasChatGptOAuth: hasCodexCredentials(),
      requireConfigured: providerInfo.authMode === 'api-key',
    });

    if (configuredProvider) return connect(configuredProvider);
  }

  const ambientProvider = resolveProviderFromCatalog({
    hasChatGptOAuth: hasCodexCredentials(),
    requireConfigured: true,
  });
  if (ambientProvider) return connect(ambientProvider);

  // Legacy path found nothing — fall back to env detection (local
  // Ollama, ChatGPT OAuth, …) so a $0 local machine can still run.
  const detected = detectProviderFromEnv();
  return detected && connect(detected);
}

/**
 * Async companion used by commands that intentionally compare arbitrary
 * explicit models. xAI can publish a model before it appears in the static
 * catalog; in that case an existing subscription OAuth login must still win
 * over an unrelated ambient provider.
 */
export async function resolveCommandProviderWithOAuth(
  options: { explicitModel?: string } = {},
): Promise<ResolvedCommandProvider | null> {
  const explicitModel = options.explicitModel?.trim();
  if (explicitModel && inferProvider(explicitModel) === 'xai') {
    // The subscription login is tried FIRST. `buddy login xai` is an explicit act
    // meaning "bill my SuperGrok plan"; an XAI_API_KEY in a .env file is passive
    // configuration that may be stale. Measured on 2026-09-02: the ambient key was
    // out of credits (403 permission-denied) while the subscription answered
    // normally, so preferring the key silently swapped a working credential for a
    // dead one. This mirrors the ChatGPT-login precedence in index.ts.
    try {
      const { getValidXaiAccessToken, hasXaiCredentials, XAI_OAUTH_BASE_URL } = await import(
        '../providers/xai-oauth.js'
      );
      if (hasXaiCredentials()) {
        const token = await getValidXaiAccessToken();
        if (token) {
          return {
            apiKey: token,
            baseURL: XAI_OAUTH_BASE_URL,
            model: explicitModel,
            providerLabel: 'grok-oauth',
          };
        }
      }
    } catch {
      /* Fall through: a broken login must never strand a working API key. */
    }
    const catalogProvider = resolveProviderFromCatalog({
      providerOverride: 'grok',
      hasChatGptOAuth: hasCodexCredentials(),
      requireConfigured: true,
    });
    if (catalogProvider) {
      return {
        apiKey: catalogProvider.apiKey,
        baseURL: catalogProvider.baseURL,
        model: explicitModel,
        providerLabel: catalogProvider.provider,
      };
    }
  }
  return resolveCommandProvider(options);
}

/**
 * The Codex / ChatGPT-OAuth backend (`chatgpt.com/backend-api/codex`) only
 * accepts Codex-family models. When provider resolution crosses over to that
 * backend — e.g. no Grok key, so the default `grok-code-fast-1` falls through
 * to ChatGPT OAuth — the mismatched model is rejected by the backend (400
 * "model … not supported when using Codex with a ChatGPT account"), breaking
 * every headless command (`goal`/`loop`/`flow`/`research`) out of the box for a
 * ChatGPT-authed user who never set a model. Coerce to the backend's own Codex
 * default, preserving an already-Codex model or an explicit `--model` request.
 * No-op for non-Codex backends.
 */
export function reconcileModelForBackend(
  model: string | undefined,
  baseURL: string | undefined,
  backendDefaultModel: string | undefined,
  explicitModel: boolean = false,
): string | undefined {
  const isCodexBackend = !!baseURL && baseURL.includes('chatgpt.com/backend-api/codex');
  if (!isCodexBackend) return model;
  if (explicitModel && model) return normalizeChatGptOAuthModel(model);
  if (model && mayBeChatGptModel(model)) return normalizeChatGptOAuthModel(model);
  if (backendDefaultModel && isChatGptSubscriptionModel(backendDefaultModel)) {
    return normalizeChatGptOAuthModel(backendDefaultModel);
  }
  return CHATGPT_OAUTH_DEFAULT_MODEL;
}

function resolveExplicitOllamaModel(
  explicitModel: string | undefined,
  savedProvider: string | undefined,
): ResolvedCommandProvider | null {
  const model = explicitModel?.trim();
  if (!model || !isLocalOllamaModel(model, savedProvider)) return null;

  let host = getOllamaBaseUrl();
  if (!/^https?:\/\//i.test(host)) host = `http://${host}`;
  if (!host.endsWith('/v1')) host = host.replace(/\/+$/, '') + '/v1';

  return {
    apiKey: 'ollama',
    baseURL: host,
    model,
    providerLabel: 'ollama',
  };
}

/** OpenRouter routing variants: the same `name:suffix` shape as an Ollama tag. */
const OPENROUTER_VARIANT = /:(?:free|nitro|online|extended|floor|exacto|thinking|beta)$/;
/** OpenAI fine-tunes (`ft:…`) and Bedrock revisions (`…-v1:0`) are not tags either. */
const HOSTED_COLON_ID = /^ft:|-v\d+:\d+$/;

/** Served by Ollama's cloud: `:480b-cloud`, `:cloud`. */
const OLLAMA_CLOUD_TAG = /[:-]cloud$/;
/** Registries whose `host/org/model:tag` names Ollama pulls itself. */
const OLLAMA_REGISTRY = /^(?:hf\.co|huggingface\.co|ollama)\//;

/**
 * A model that must run on Ollama. A `name:tag` id is an Ollama id even when
 * its family (deepseek, mistral, gpt-oss…) also exists at a cloud provider:
 * the prompt must not leave the machine because of the name alone. The saved
 * provider comes before what the name resembles: one that serves many vendors
 * (OpenRouter, LM Studio, Ollama Cloud…) keeps every id, a host of open models
 * (Groq…) keeps those without an Ollama size tag, and a first-party one (Grok,
 * Mistral…) never serves these names.
 */
function isLocalOllamaModel(model: string, savedProvider: string | undefined): boolean {
  const normalized = model.trim().toLowerCase();
  if (OPENROUTER_VARIANT.test(normalized)) return false;
  const saved = savedProvider && (findRuntimeProvider(savedProvider)?.id ?? savedProvider);
  const configured = Boolean(process.env.OLLAMA_HOST?.trim() || process.env.OLLAMA_BASE_URL?.trim());
  if (OLLAMA_CLOUD_TAG.test(normalized)) return saved ? saved === 'ollama' : !process.env.OLLAMA_API_KEY?.trim();
  if (saved && saved !== 'ollama' && !FIRST_PARTY_PROVIDERS.has(saved)) return false;
  if (normalized.includes('/') && !OLLAMA_REGISTRY.test(normalized)) {
    // `org/model` is a hub or OpenRouter id; `org/model:tag` is as much an Ollama one.
    if (!normalized.includes(':')) return false;
    return saved ? saved === 'ollama' : configured && !process.env.OPENROUTER_API_KEY?.trim();
  }
  if (saved && OPEN_MODEL_HOSTS.has(saved) && !OLLAMA_SIZE_TAG.test(normalized)) return false;
  const family = inferProvider(normalized);
  if (family === 'ollama' || normalized.startsWith('devstral-small-2')) return true;
  if (HOSTED_COLON_ID.test(normalized)) return false;
  if (OLLAMA_SIZE_TAG.test(normalized)) return true;
  if (!configured) return false;
  if (/^[^:]+:[^:/]+$/.test(normalized)) return true;
  // Without a tag, only a name no cloud family claims, and no saved provider.
  return family === null && !saved && !normalized.includes('/')
    && detectProviderFromEnv()?.provider === 'ollama';
}

function resolveExplicitChatGptModel(explicitModel: string | undefined): ResolvedCommandProvider | null {
  const model = explicitModel?.trim();
  if (!model || !mayBeChatGptModel(model)) return null;

  const detected = detectProviderFromEnv();
  if (detected?.provider !== 'chatgpt') return null;

  return {
    apiKey: detected.apiKey,
    baseURL: detected.baseURL,
    model: normalizeChatGptOAuthModel(model),
    providerLabel: detected.provider,
  };
}
