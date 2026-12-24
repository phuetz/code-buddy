import { isModelIdentifier, MAX_MODEL_ID_LENGTH } from '../config/model-identifier.js';
import { modelFetch } from '../providers/model-egress.js';
/**
 * Provider Command
 *
 * CLI commands for managing AI providers (Claude, ChatGPT, Grok, Gemini)
 */

import { Command } from 'commander';
import { logger } from "../utils/logger.js";
import { getSettingsManager } from '../utils/settings-manager.js';
import { chosenConnection, saveProvider } from '../config/saved-key.js';
import { hasCodexCredentials } from '../providers/codex-oauth.js';
import {
  findRuntimeProvider,
  savedProviderAddress,
  getPluginNativeRuntimeProviderCatalog,
  getProviderEnvSummary,
  getRuntimeProviderCatalog,
  isProviderConfigured,
  resolvePluginRuntimeProvider,
  type RuntimeProviderCatalogEntry,
  type RuntimeProviderId,
} from '../providers/provider-catalog.js';
import { buildModelInventory } from '../fleet/model-inventory.js';
import { fetchOllamaStatus } from './ollama.js';
import { savedLocalAddress } from '../utils/configured-provider.js';
import { DEFAULT_BASE_URL, isSameDestination } from '../utils/base-url.js';
import { modelProviderEndpoint } from '../config/model-role-resolver.js';
import { namedModelWarning, previewSessionModel, savedSessionModel } from '../config/session-model.js';
import { isSameProvider, savedConnection, withModel } from '../config/model-owner.js';

interface ProviderInfo {
  name: string;
  envVar: string;
  envVars: string[];
  apiKeyEnvVars: string[];
  models: string[];
  defaultModel: string;
  baseURL?: string;
  freeTier?: string;
  providerId: RuntimeProviderId;
  authMode: RuntimeProviderCatalogEntry['authMode'];
}

const PROVIDER_COMMAND_KEYS: Record<RuntimeProviderId, string> = {
  chatgpt: 'chatgpt',
  'agy-cli': 'agy-cli',
  'claude-cli': 'claude-cli',
  ollama: 'ollama',
  lemonade: 'lemonade',
  'ollama-cloud': 'ollama-cloud',
  lmstudio: 'lmstudio',
  grok: 'grok',
  gemini: 'gemini',
  openai: 'openai',
  anthropic: 'claude',
  mistral: 'mistral',
  groq: 'groq',
  together: 'together',
  fireworks: 'fireworks',
  openrouter: 'openrouter',
  novita: 'novita',
  zai: 'zai',
  'kimi-coding': 'kimi-coding',
  'kimi-coding-cn': 'kimi-coding-cn',
  arcee: 'arcee',
  gmi: 'gmi',
  minimax: 'minimax',
  'minimax-cn': 'minimax-cn',
  alibaba: 'alibaba',
  'alibaba-coding-plan': 'alibaba-coding-plan',
  kilocode: 'kilocode',
  xiaomi: 'xiaomi',
  'tencent-tokenhub': 'tencent-tokenhub',
  'opencode-zen': 'opencode-zen',
  'opencode-go': 'opencode-go',
  deepseek: 'deepseek',
  huggingface: 'huggingface',
  nvidia: 'nvidia',
  stepfun: 'stepfun',
  omniroute: 'omniroute',
  ai21: 'ai21',
  'ant-ling': 'ant-ling',
  cerebras: 'cerebras',
  cohere: 'cohere',
  deepinfra: 'deepinfra',
  'featherless-ai': 'featherless-ai',
  friendliai: 'friendliai',
  hyperbolic: 'hyperbolic',
  inception: 'inception',
  'inference-net': 'inference-net',
  internlm: 'internlm',
  liquid: 'liquid',
  longcat: 'longcat',
  modelscope: 'modelscope',
  nscale: 'nscale',
  openadapter: 'openadapter',
  pioneer: 'pioneer',
  reka: 'reka',
  sambanova: 'sambanova',
  sarvam: 'sarvam',
  scaleway: 'scaleway',
  tokenrouter: 'tokenrouter',
  typhoon: 'typhoon',
  zenmux: 'zenmux',
  vllm: 'vllm',
  custom: 'custom',
  azure: 'azure',
  bedrock: 'bedrock',
  copilot: 'copilot',
};

export const PROVIDERS: Record<string, ProviderInfo> = Object.fromEntries(
  getRuntimeProviderCatalog()
    .filter((entry) => entry.runtimeSupport === 'direct')
    .map((entry) => {
      const key = PROVIDER_COMMAND_KEYS[entry.id];
      return [
        key,
        {
          name: entry.label,
          envVar: getProviderEnvSummary(entry),
          envVars: entry.id === 'chatgpt'
            ? ['CODEBUDDY_CHATGPT_OAUTH']
            : [...entry.apiKeyEnvKeys, ...entry.baseUrlEnvKeys],
          apiKeyEnvVars: entry.apiKeyEnvKeys,
          models: entry.models,
          defaultModel: entry.defaultModel,
          baseURL: entry.defaultBaseURL,
          ...(entry.freeTier ? { freeTier: entry.freeTier } : {}),
          providerId: entry.id,
          authMode: entry.authMode,
        } satisfies ProviderInfo,
      ];
    }),
);

function firstEnvValue(keys: string[]): string | undefined {
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

async function probeOpenAiCompatibleRuntime(baseUrl: string, timeoutMs = 800): Promise<boolean> {
  const root = baseUrl.replace(/\/v1\/?$/, '').replace(/\/+$/, '');
  if (!root) return false;
  try {
    const response = await modelFetch(`${root}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok;
  } catch {
    return false;
  }
}

export async function collectRuntimeActiveProviderIds(overrides: {
  ollamaUrl?: string;
  lmStudioUrl?: string;
  vllmUrl?: string;
  lemonadeUrl?: string;
  omnirouteUrl?: string;
} = {}): Promise<Set<string>> {
  const endpoint = (provider: string) => savedLocalAddress(provider) ?? modelProviderEndpoint(provider);
  const lmStudioUrl = overrides.lmStudioUrl ?? endpoint('lmstudio')!;
  const vllmUrl = overrides.vllmUrl ?? endpoint('vllm')!;
  const lemonadeUrl = overrides.lemonadeUrl ?? endpoint('lemonade')!;
  const omnirouteUrl = overrides.omnirouteUrl ?? endpoint('omniroute')!;

  const [ollamaStatus, lmStudioOk, vllmOk, lemonadeOk, omnirouteOk] = await Promise.all([
    fetchOllamaStatus(overrides.ollamaUrl ?? endpoint('ollama')),
    probeOpenAiCompatibleRuntime(lmStudioUrl),
    probeOpenAiCompatibleRuntime(vllmUrl),
    probeOpenAiCompatibleRuntime(lemonadeUrl),
    probeOpenAiCompatibleRuntime(omnirouteUrl),
  ]);

  const active = new Set<string>();
  if (ollamaStatus.reachable) active.add('ollama');
  if (lmStudioOk) active.add('lmstudio');
  if (vllmOk) active.add('vllm');
  if (lemonadeOk) active.add('lemonade');
  if (omnirouteOk) active.add('omniroute');
  return active;
}

function getConfiguredProviders(): string[] {
  const configured: string[] = [];

  for (const [key, info] of Object.entries(PROVIDERS)) {
    const entry = findRuntimeProvider(info.providerId);
    if (entry && isProviderConfigured(entry, process.env, hasCodexCredentials())) {
      configured.push(key);
    }
  }

  return configured;
}

function getConfiguredPluginNativeProviders(): string[] {
  const configured: string[] = [];
  for (const entry of getPluginNativeRuntimeProviderCatalog()) {
    if (isProviderConfigured(entry, process.env, hasCodexCredentials())) {
      configured.push(entry.id);
    }
  }
  return configured;
}

function getCurrentProvider(): string {
  const manager = getSettingsManager();
  const settings = manager.loadUserSettings();
  return settings.provider || 'grok';
}

async function checkLocalChoice(key: string, requested?: string) {
  const entry = findRuntimeProvider(key);
  if (!entry || !['ollama', 'lmstudio', 'lemonade', 'vllm'].includes(entry.id)) return;
  const manager = getSettingsManager();
  const saved = manager.readUserSettingsIfPresent({ preserveMissingModelFields: true });
  const same = saved !== undefined && isSameProvider(savedConnection(saved), entry.id);
  const { localProviderChoice } = await import('../providers/local-provider-choice.js');
  const choice = await localProviderChoice(key, requested, {
    baseURL: same && !firstEnvValue(entry.baseUrlEnvKeys) ? savedProviderAddress(key, saved.baseURL) : undefined,
    model: savedSessionModel(entry.id).settingsModel ?? undefined,
    defaultModel: same ? saved.defaultModel : undefined,
  });
  if (choice.warning) console.warn(`Warning: ${choice.warning}`);
  return choice;
}

function replaceProjectModel(model: string, providerId: string | undefined): void {
  if (getSettingsManager().replaceProjectModel(model, providerId)) {
    console.log('   The model of this project is updated too (.codebuddy/settings.json).');
  }
}

/** Never a refusal: a model named by the user is kept, whatever its name. */
function warnAboutName(model: string, provider: string | undefined): void {
  const saved = getSettingsManager().readUserSettingsIfPresent({ preserveMissingModelFields: true });
  // A proxy saved for this provider answers in its place.
  // The xAI address was written by older versions next to any provider.
  const address = saved && isSameProvider(savedConnection(saved), provider) && !isSameDestination(saved.baseURL, DEFAULT_BASE_URL)
    ? savedProviderAddress(provider, saved.baseURL) : undefined;
  const warning = namedModelWarning(model, provider, address);
  if (warning) console.warn(`Warning: ${warning}`);
}

function getCurrentModel(): string | undefined {
  const manager = getSettingsManager();
  return manager.getCurrentModel();
}

function validModel(model: string): boolean {
  if (isModelIdentifier(model)) return true;
  console.warn(`Invalid model name. Use 1 to ${MAX_MODEL_ID_LENGTH} characters without control characters.`);
  process.exitCode = 1;
  return false;
}

export function createProviderCommand(): Command {
  const provider = new Command('provider')
    .description('Manage AI providers');

  // List providers
  provider
    .command('list')
    .alias('ls')
    .description('List available AI providers')
    .option('--free', 'List only providers with a free tier')
    .action(async (options: { free?: boolean }) => {
      const configured = getConfiguredProviders();
      const configuredPluginProviders = getConfiguredPluginNativeProviders();
      const current = resolveProviderCommandKey(getCurrentProvider()) || getCurrentProvider();
      const runtimeActive = await collectRuntimeActiveProviderIds();

      console.log(options.free ? '\nFree-tier AI Providers:\n' : '\nAvailable AI Providers:\n');

      for (const [key, info] of Object.entries(PROVIDERS)) {
        if (options.free && !info.freeTier) continue;

        const isConfigured = configured.includes(key) || runtimeActive.has(info.providerId);
        const isCurrent = key === current;
        const status = isConfigured ? '✅' : '❌';
        const marker = isCurrent ? ' (active)' : '';
        const freeMarker = info.freeTier ? '🆓 ' : '';

        console.log(`  ${status} ${freeMarker}${info.name}${marker}`);
        console.log(`     Key: ${key}`);
        console.log(`     Env: ${info.envVar}`);
        if (options.free) {
          console.log(`     Free tier: ${info.freeTier}`);
          console.log(`     Base URL: ${info.baseURL ?? 'none'}`);
          if (info.authMode === 'local') {
            console.log(`     Enable with: ${info.envVar} (local runtime / gateway — no API key by default)`);
          } else {
            console.log(`     API key env: ${info.apiKeyEnvVars.join(' | ') || 'none'}`);
          }
        }
        console.log(`     Models: ${info.models.slice(0, 3).join(', ')}${info.models.length > 3 ? '...' : ''}`);
        console.log('');
      }

      const pluginProviders = getPluginNativeRuntimeProviderCatalog();
      if (!options.free && pluginProviders.length > 0) {
        console.log('Plugin-native providers (available through bundled transports):\n');
        for (const entry of pluginProviders) {
          const status = configuredPluginProviders.includes(entry.id) ? '✅' : '❌';
          const runtime = resolvePluginRuntimeProvider(entry.id);
          console.log(`  ${status} ${entry.label}`);
          console.log(`     Key: ${PROVIDER_COMMAND_KEYS[entry.id]}`);
          console.log(`     Env: ${getProviderEnvSummary(entry)}`);
          console.log(`     Transport: ${runtime?.pluginId ?? 'bundled plugin'}`);
          console.log(`     Models: ${entry.models.slice(0, 3).join(', ')}${entry.models.length > 3 ? '...' : ''}`);
          console.log('');
        }
      }

      if (configured.length === 0 && configuredPluginProviders.length === 0 && runtimeActive.size === 0) {
        console.log('⚠️  No providers configured. Run `buddy onboard` or `buddy login`.');
      }
    });

  // Show current provider
  provider
    .command('current')
    .alias('show')
    .description('Show current active provider')
    .action(async () => {
      // The same choice as the next session: a model may be kept for a provider that is not saved.
      const session = previewSessionModel({});
      const isKnown = session.provider !== 'unknown';
      const current = isKnown ? session.provider : getCurrentProvider();
      const model = isKnown ? session.model : getCurrentModel();
      const key = resolveProviderCommandKey(current) || current;
      const info = PROVIDERS[key];

      console.log(`\nActive Provider: ${info?.name || current}`);
      console.log(`Model: ${model || info?.defaultModel || 'default'}`);

      const configured = getConfiguredProviders();
      if (key === 'claude-cli') {
        console.log('Claude Code CLI login is checked on first request; run `claude auth login` if needed.');
      } else if (info?.authMode === 'api-key' && !configured.includes(key)) {
        console.log(`\n⚠️  Warning: ${info?.envVar || 'API key'} not set`);
      }
    });

  // Set provider
  provider
    .command('set <provider>')
    .alias('use')
    .description('Set the active AI provider')
    .option('-m, --model <model>', 'Also set the model')
    .action(async (providerKey: string, options: { model?: string }) => {
      const key = resolveProviderCommandKey(providerKey);

      if (!key || !PROVIDERS[key]) {
        logger.error(`❌ Unknown provider: ${providerKey}`);
        logger.error(`   Available: ${Object.keys(PROVIDERS).join(', ')}`);
        process.exit(1);
      }

      const configured = getConfiguredProviders();
      if (key === 'claude-cli') {
        console.log('Claude Code CLI login is checked on first request; run `claude auth login` if needed.');
      } else if (PROVIDERS[key].authMode === 'api-key' && !configured.includes(key)) {
        console.warn(`⚠️  Warning: ${PROVIDERS[key].envVar} not set`);
        console.warn(`   Provider will fail without API key`);
      }

      if (options.model !== undefined && !validModel(options.model)) return;
      const local = await checkLocalChoice(key, options.model);
      if (local && !local.model) {
        process.exitCode = 1;
        return;
      }
      const model = options.model ?? local?.model ?? PROVIDERS[key].defaultModel;
      if (!validModel(model)) return;
      const { providerId, baseURL } = PROVIDERS[key];
      saveProvider({ provider: key, baseURL: local?.baseURL ?? baseURL, model, defaultModel: model }, undefined, options.model === undefined);
      replaceProjectModel(model, providerId);
      if (options.model && !local?.warning) warnAboutName(model, providerId);
      if (local?.warning) {
        console.log(`Saved provider: ${PROVIDERS[key].name}, model: ${model} (unverified)`);
        return;
      }
      console.log(`✅ Active provider set to: ${PROVIDERS[key].name}`);
      console.log(options.model || local ? `✅ Model set to: ${model}` : `   Using default model: ${model}`);
    });

  // List models for a provider
  provider
    .command('models [provider]')
    .description('List available models for a provider')
    .action(async (providerKey?: string) => {
      const key = resolveProviderCommandKey(providerKey || getCurrentProvider());

      if (!key || !PROVIDERS[key]) {
        logger.error(`❌ Unknown provider: ${providerKey}`);
        process.exit(1);
      }

      const info = PROVIDERS[key];
      const currentModel = savedSessionModel(info.providerId).settingsModel;
      const savedURL = savedLocalAddress(info.providerId);
      const inventoryProvider = !savedURL && key === 'lmstudio' ? 'lm-studio' : info.providerId;
      const baseURL = savedURL ?? modelProviderEndpoint(info.providerId);
      const inventory = !savedURL && (key === 'ollama' || key === 'lmstudio')
        ? await buildModelInventory({ includeTailnetPeers: key === 'ollama' })
        : baseURL ? await buildModelInventory({ discoveryTarget: {
          provider: info.providerId, baseURL, apiKey: savedURL ? undefined : firstEnvValue(info.apiKeyEnvVars),
        } }).catch(() => null) : null;
      const discoveredModels = inventory?.entries.filter((entry) => entry.provider === inventoryProvider) ?? [];
      const models = discoveredModels.length > 0
        ? discoveredModels.map((entry) => ({
          id: entry.model,
          label: entry.machineLabel,
          baseURL: entry.baseURL,
          bestFor: entry.bestFor,
          launchHint: entry.launchHint,
        }))
        : info.models.map((model) => ({
          id: model,
          label: '',
          baseURL: info.baseURL,
          bestFor: [],
          launchHint: '',
        }));

      console.log(`\nModels for ${info.name}:\n`);

      for (const model of models) {
        const isDefault = model.id === info.defaultModel;
        const isCurrent = model.id === currentModel;
        const markers: string[] = [];
        if (isDefault) markers.push('default');
        if (isCurrent) markers.push('active');

        const suffix = markers.length > 0 ? ` (${markers.join(', ')})` : '';
        const discovery = model.label
          ? ` [${model.label}${model.baseURL ? ` · ${model.baseURL}` : ''}]`
          : '';
        const bestFor = model.bestFor.length > 0 ? ` {${model.bestFor.join(', ')}}` : '';
        console.log(`  • ${model.id}${suffix}${discovery}${bestFor}`);
        if (model.launchHint) {
          console.log(`      launch: ${model.launchHint}`);
        }
      }
    });

  provider
    .command('inventory')
    .description('Show runtime-discovered models across local and network machines')
    .option('--json', 'Output JSON')
    .option('--best-for <tag>', 'Filter by usage tag, e.g. voice, coding, council, review')
    .action(async (options: { json?: boolean; bestFor?: string }) => {
      const snapshot = await buildModelInventory({
        includeTailnetPeers: true,
        forceCapabilityRefresh: true,
      });
      const bestFor = options.bestFor?.trim().toLowerCase();
      const entries = bestFor
        ? snapshot.entries.filter((entry) => entry.bestFor.some((tag) => tag.toLowerCase() === bestFor))
        : snapshot.entries;

      if (options.json) {
        console.log(JSON.stringify({ ...snapshot, entries }, null, 2));
        return;
      }

      console.log(`\nRuntime model inventory (${entries.length} model${entries.length === 1 ? '' : 's'}):\n`);
      if (entries.length === 0) {
        console.log(bestFor
          ? `  No discovered models tagged for ${bestFor}.`
          : '  No runtime-discovered models found.');
        return;
      }

      for (const entry of entries) {
        const providerName = entry.runtimeProvider || entry.provider;
        const benchmark = typeof entry.benchmarkScore === 'number'
          ? ` | score ${Math.round(entry.benchmarkScore)}`
          : '';
        const best = entry.bestFor.length > 0 ? ` | best: ${entry.bestFor.join(', ')}` : '';
        console.log(`  • ${entry.model} [${providerName}/${entry.executionLocation}] on ${entry.machineLabel}${benchmark}${best}`);
        if (entry.baseURL) {
          console.log(`      url: ${entry.baseURL}`);
        }
        console.log(`      launch: ${entry.launchHint}`);
      }
    });

  // Set model
  provider
    .command('model <model>')
    .description('Set the AI model to use')
    .action(async (model: string) => {
      const { detectConfiguredProvider } = await import('../utils/configured-provider.js');
      const found = detectConfiguredProvider()?.provider;
      if (!validModel(model)) return;
      const manager = getSettingsManager();
      const saved = manager.loadUserSettings({ preserveMissingModelFields: true });
      // The provider of this terminal, else the connection someone saved. Without either, the
      // model stays alone: nothing is written under the name of a provider nobody chose.
      const connection = found ?? chosenConnection();
      const key = connection && resolveProviderCommandKey(connection);
      const local = key ? await checkLocalChoice(key, model) : undefined;
      const provider = key ? PROVIDERS[key]?.providerId : connection;
      const update = provider ? withModel(saved, provider, model) : { model };
      manager.saveUserSettings({ ...update, ...(local && update.model ? { defaultModel: model } : {}) });
      replaceProjectModel(model, provider);
      console.log(local && local.warning ? `Saved model: ${model} (unverified)` : `✅ Model set to: ${model}`);
      if (!local?.warning) warnAboutName(model, provider);
    });

  return provider;
}

export function resolveProviderCommandKey(provider: string): string | null {
  const normalized = provider.toLowerCase();
  if (PROVIDERS[normalized]) return normalized;
  const entry = findRuntimeProvider(normalized);
  if (!entry) return null;
  if (entry.runtimeSupport !== 'direct') return null;
  return PROVIDER_COMMAND_KEYS[entry.id] ?? null;
}

export default createProviderCommand;
