/**
 * `buddy models list|show`
 *
 * Lit le TOML existant. N'écrit rien. Sans `--config`, la fusion est celle
 * de la session : fichier utilisateur, puis `.codebuddy/config.toml` du
 * répertoire courant. `refresh` passe par l'inventaire fournisseur partagé.
 */

import { existsSync, readFileSync } from 'node:fs';
import { Command } from 'commander';
import { t, type I18nStrings } from '../i18n/index.js';

import {
  type CatalogueDocument,
  type CatalogueEntry,
  aliasMap,
  assertUserCatalogue,
  builtinCatalogueEntries,
  capabilityOverlays,
  mergeCatalogue,
  parseCatalogueConfig,
  selectionFromDocument,
} from '../config/model-catalogue.js';
import { fastSessionModel, previewSessionModel } from '../config/session-model.js';
import { modelSettingsPath } from '../config/model-capability-data.js';
import { UNKNOWN_MODEL_LIMITS } from '../config/model-limits.js';
import { getModelPriceSource, getModelPricing } from '../config/model-pricing.js';
import {
  explainModelToolConfig, findModelToolConfig, getModelToolConfig, type ModelLimitSource,
} from '../config/model-tools.js';
import { canonicalModelProvider, readModelsCache, refreshModels } from '../config/model-discovery-cache.js';
import { modelProviderEndpoint, resolveModelRole, MODEL_ROLE_NAMES, type ModelRoleOptions } from '../config/model-role-resolver.js';
import { refreshPublicCatalog } from '../config/public-model-catalog.js';
import { resolveAuxiliaryLlm, visionModel } from '../providers/auxiliary-llm.js';
import { resolveModelAccess } from '../providers/model-access.js';
import { detectConfiguredProvider, savedLocalAddress } from '../utils/configured-provider.js';
import { ROLE_COMPATIBILITY_FALLBACKS } from '../config/model-fallbacks.js';

export interface ModelsCommandIO {
  configText?: string;
  configPath?: string;
  profile?: string;
  env?: NodeJS.ProcessEnv;
  provider?: string;
  baseURL?: string;
}

function loadDocument(options: ModelsCommandIO): CatalogueDocument {
  if (options.configText !== undefined) return parseCatalogueConfig(options.configText, t('models.provided'));
  if (options.configPath) {
    if (!existsSync(options.configPath)) {
      throw new Error(t('models.file', { path: options.configPath }));
    }
    return parseCatalogueConfig(readFileSync(options.configPath, 'utf8'), options.configPath);
  }
  const env = options.env ?? process.env;
  return assertUserCatalogue(env, true) ?? parseCatalogueConfig('', t('models.provided'));
}

function mergedEntries(document: CatalogueDocument, options: ModelsCommandIO): Record<string, CatalogueEntry> {
  const builtin = builtinCatalogueEntries();
  const env = options.env ?? process.env;
  if (env.CODEBUDDY_DYNAMIC_MODELS === 'true') {
    const provider = canonicalModelProvider(options.provider ?? env.CODEBUDDY_PROVIDER ?? 'grok');
    const baseURL = options.baseURL ?? modelProviderEndpoint(provider, env);
    const cache = baseURL ? readModelsCache(provider, baseURL, env) : null;
    for (const model of cache?.models ?? []) builtin[model.id] = {
      ...builtin[model.id], id: model.id, provider,
      ...(model.capabilities && model.vision !== undefined ? { vision: model.vision } : {}),
      ...(model.capabilities && model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
      ...(model.capabilities && model.tools !== undefined ? { tools: model.tools } : {}),
    };
  }
  return mergeCatalogue(builtin, document);
}

function shownCapabilities(entry: CatalogueEntry, document: CatalogueDocument): {
  contextWindow: number;
  maxOutputTokens: number;
  supportsReasoning: boolean;
  supportsVision: boolean;
  supportsToolCalls: boolean;
} {
  const key = entry.modelId || entry.id;
  const base = getModelToolConfig(key);
  const overlays = capabilityOverlays(document);
  const extra = overlays[entry.id.toLowerCase()] ?? (entry.modelId ? overlays[entry.modelId.toLowerCase()] : undefined);
  return {
    contextWindow: extra?.contextWindow ?? base.contextWindow ?? UNKNOWN_MODEL_LIMITS.contextWindow,
    maxOutputTokens: extra?.maxOutputTokens ?? base.maxOutputTokens ?? UNKNOWN_MODEL_LIMITS.maxOutputTokens,
    supportsReasoning: extra?.supportsReasoning ?? entry.reasoning ?? Boolean(base.supportsReasoning),
    supportsVision: extra?.supportsVision ?? entry.vision ?? Boolean(base.supportsVision),
    supportsToolCalls: extra?.supportsToolCalls ?? entry.tools ?? Boolean(base.supportsToolCalls),
  };
}

function origin(entry: CatalogueEntry, document: CatalogueDocument, field: string, integrated: boolean): string {
  const patch = document.models[entry.id];
  if (patch?.present.has(field)) return 'configuration';
  if (['reasoning', 'vision', 'tools'].includes(field) && Object.prototype.hasOwnProperty.call(entry, field)) return t('models.discovery');
  return integrated ? t('models.built_in') : t('models.fallback');
}

export function renderModelsList(options: ModelsCommandIO = {}): string {
  const document = loadDocument(options);
  const session = previewSessionModel({ ...options, document });
  const entries = mergedEntries(document, { ...options, provider: session.provider, baseURL: session.baseURL });
  const lines = [
    'mode: merge',
    `${t('models.primary')}: ${describeChoice(session)}`,
    t('models.models') + ':',
  ];
  const ids = Object.keys(entries).sort();
  for (const id of ids) {
    const entry = entries[id];
    if (!entry) continue;
    const user = document.models[id] ? t('models.override') : builtinCatalogueEntries()[id] ? t('models.built_in') : t('models.discovered');
    const shown = shownCapabilities(entry, document);
    lines.push(`- ${id} [${user}] ${t('models.context')}=${shown.contextWindow}`);
  }
  return `${lines.join('\n')}\n`;
}

const SOURCE_LABELS: Record<Exclude<ModelLimitSource, 'estimated'>, keyof I18nStrings> = {
  user: 'models.setting', provider: 'models.provider', shipped: 'models.shipped',
  catalogue: 'models.catalogue', fallback: 'models.safe',
};

/** What the engine really uses, and where each value comes from. */
function effectiveLines(
  model: string,
  baseURL: string | undefined,
  configured: ReturnType<typeof capabilityOverlays>[string] = {},
): string[] {
  const { config: engine, sources: origins, estimatedFrom, provider } = explainModelToolConfig(model, baseURL);
  const config = { ...engine, ...Object.fromEntries(Object.entries(configured)
    .filter(([field]) => origins[field as keyof typeof origins] !== 'user')) };
  const sources = { ...origins, ...Object.fromEntries(Object.keys(configured).map(field => [field, 'user' as const])) };
  const yesNo = (value: boolean | undefined) => t(value ? 'common.yes' : 'common.no').toLowerCase();
  const from = (source: ModelLimitSource): string =>
    source === 'estimated' ? t('models.estimated', { model: estimatedFrom ?? '' }) : t(SOURCE_LABELS[source]);
  const price = getModelPricing(model, 0, baseURL);
  const priceSource = getModelPriceSource(model, baseURL);
  return [
    ...(provider ? [`- ${t('models.served')}: ${provider}`] : []),
    `- ${t('models.context')}: ${config.contextWindow} (${from(sources.contextWindow)})`,
    `- ${t('models.max_output')}: ${config.maxOutputTokens} (${from(sources.maxOutputTokens)})`,
    `- vision: ${yesNo(config.supportsVision)} (${from(sources.supportsVision)})`,
    `- ${t('models.tools')}: ${yesNo(config.supportsToolCalls !== false)} (${from(sources.supportsToolCalls)})`,
    `- ${t('models.reasoning')}: ${yesNo(config.supportsReasoning)} (${from(sources.supportsReasoning)})`,
    priceSource === 'unknown'
      ? `- ${t('models.price')}: ${t('models.unknown')}`
      : `- ${t('models.price')}: ${price.inputPerMillion} $ / ${price.outputPerMillion} $ ${t('models.per_million')} (${from(priceSource)})`,
    `- ${t('models.edit')}: ${modelSettingsPath()}`,
  ];
}

export function renderModelShow(model: string, options: ModelsCommandIO = {}): string {
  const document = loadDocument(options);
  const entries = mergedEntries(document, options);
  const aliases = aliasMap(document);
  const choice = selectionFromDocument(document, {
    cli: model,
    profileName: options.profile,
    aliases,
  });
  const entry = Object.values(entries).find((candidate) =>
    candidate.id.toLowerCase() === choice.model.toLowerCase()
    || candidate.modelId?.toLowerCase() === choice.model.toLowerCase(),
  ) ?? entries[choice.model];
  if (!entry) {
    // A model released after this version is not in the table: say what is known of it.
    const explained = explainModelToolConfig(choice.model, options.baseURL);
    if (explained.sources.contextWindow === 'fallback' && !explained.provider) {
      throw new Error(t('models.absent', { model }));
    }
    return `${[`id: ${choice.model}`, ...effectiveLines(choice.model, options.baseURL), `${t('models.requested')}: ${choice.requested}`, `source: ${choice.source}`].join('\n')}\n`;
  }
  const shown = shownCapabilities(entry, document);
  const integrated = findModelToolConfig(entry.modelId || entry.id) !== null;
  const lines = [
    `id: ${entry.id}`,
    `${t('models.context')}: ${shown.contextWindow} (${origin(entry, document, 'contextWindow', integrated)})`,
    `${t('models.output')}: ${shown.maxOutputTokens} (${origin(entry, document, 'maxTokens', integrated)})`,
    `${t('models.reasoning')}: ${String(shown.supportsReasoning)} (${origin(entry, document, 'reasoning', integrated)})`,
    `vision: ${String(shown.supportsVision)} (${origin(entry, document, 'vision', integrated)})`,
    `${t('models.tools')}: ${String(shown.supportsToolCalls)} (${origin(entry, document, 'tools', integrated)})`,
    `${t('models.requested')}: ${choice.requested}`,
    `source: ${choice.source}`,
  ];
  if (choice.provider) lines.push(`${t('models.provider')}: ${choice.provider}`);
  if (choice.baseUrl) lines.push(`url: ${choice.baseUrl}`);
  lines.push(t('models.effective') + ':', ...effectiveLines(
    entry.modelId || entry.id,
    choice.baseUrl ?? options.baseURL,
    capabilityOverlays(document)[entry.id.toLowerCase()],
  ));
  return `${lines.join('\n')}\n`;
}

function auxiliaryModel(role: 'reasoning' | 'vision', session: ReturnType<typeof previewSessionModel>, options: ModelRoleOptions) {
  const env = options.env ?? process.env;
  const pendingVision = role === 'vision' && !session.model
    ? env.CODEBUDDY_MODEL_VISION?.trim() || (session.provider === 'ollama' ? env.CODEBUDDY_VISION_MODEL?.trim() : undefined)
    : undefined;
  const decision = resolveAuxiliaryLlm({
    role, env, ownRoleOnly: true, allowAmbient: false,
    // Inspect routing without loading or printing the session key.
    session: session.baseURL
      ? { ...session, baseURL: session.baseURL, model: session.model || pendingVision || '', apiKey: 'preview' }
      : null,
  });
  if (decision.status !== 'resolved') {
    if (!session.baseURL && !session.model && (decision.status === 'absent' || !decision.reason)) {
      const explicit = env[`CODEBUDDY_AUXILIARY_${role.toUpperCase()}_MODEL`]?.trim() || pendingVision;
      if (explicit) return { provider: session.provider, model: explicit, source: 'env' };
    }
    if (!session.model && (decision.status === 'absent' || !decision.reason)) return session;
    return { provider: session.provider, model: t('models.unavailable'), source: decision.status };
  }
  const { provider, defaultModel: model, baseURL } = decision.provider;
  const source = decision.source === 'explicit' ? 'env' : decision.source;
  if (role === 'reasoning') return { provider, model, source };
  const choice = visionModel({ provider, baseURL, model }, options);
  return { provider, model: choice?.model ?? t('models.unavailable'),
    source: choice?.source === 'session' ? source : choice?.source ?? 'unsupported' };
}

function describeChoice(choice: { model: string | null; provider: string; source: string }): string {
  const pending = choice.provider === 'ollama' ? t('models.probe') : t('models.unavailable');
  return `${choice.model ?? pending} [${choice.provider}; ${choice.source}]`;
}

export function renderModelsRoles(options: ModelsCommandIO = {}): string {
  const document = loadDocument(options);
  const env = options.env ?? process.env;
  const context = { ...options, document, env };
  const session = previewSessionModel(context);
  const labels: Record<string, string> = {
    primary: t('models.primary'), fast: t('models.fast'), companion: t('models.companion'), reasoning: t('models.reasoning'),
  };
  const lines = MODEL_ROLE_NAMES.map(role => {
    const label = labels[role] ?? role;
    const line = (choice: Parameters<typeof describeChoice>[0], surface = 'session') =>
      `${label}: ${describeChoice(choice)} surface=${surface}`;
    if (role === 'primary') return line(session);
    if (role === 'fast') return line(fastSessionModel(context, session));
    if (role === 'reasoning' || role === 'vision') {
      const auxiliary = auxiliaryModel(role, session, context);
      return line(auxiliary);
    }
    const provider = ROLE_COMPATIBILITY_FALLBACKS[role].provider;
    const baseURL = role === 'video'
      ? env.CODEBUDDY_VIDEO_CLOUD_BASE_URL ?? modelProviderEndpoint('gemini', {})
      : modelProviderEndpoint(provider, env);
    const explicit = role === 'video' ? env.CODEBUDDY_VIDEO_CLOUD_MODEL
      : role === 'a2a' ? env.A2A_BRIDGE_DEFAULT_MODEL : undefined;
    return line(resolveModelRole(role, { env, document, provider, baseURL, explicit, profile: options.profile }), label);
  });
  return `${t('models.roles')}\n${lines.join('\n')}\n`;
}

export function createModelsCommand(): Command {
  const models = new Command('models')
    .description('List or inspect the model catalog');

  models.command('refresh [provider]')
    .description('Refresh the read-only model discovery cache (60 minute TTL)')
    .option('--base-url <url>', 'Provider API base URL')
    .option('--force', 'Bypass a fresh cache')
    .action(async (requested: string | undefined, options: { baseUrl?: string; force?: boolean }) => {
      try {
        const provider = canonicalModelProvider(requested ?? process.env.CODEBUDDY_PROVIDER ?? detectConfiguredProvider()?.provider ?? 'grok');
        const baseURL = options.baseUrl ?? savedLocalAddress(provider) ?? modelProviderEndpoint(provider);
        if (!baseURL) throw new Error(t('models.url', { provider }));
        const { apiKey } = resolveModelAccess({ named: { provider }, flags: { baseURL } });
        const [result] = await Promise.all([
          refreshModels({ provider, baseURL, apiKey, force: options.force }),
          refreshPublicCatalog({ force: options.force }),
        ]);
        process.stdout.write(`${provider}: ${result.models.length} ${t('models.models')} [${result.source}]\ndate: ${result.updatedAt}\nTTL: ${result.ttlMs} ms\n`);
        for (const model of result.models) process.stdout.write(`- ${model.id}\n`);
        if (result.warning) process.stderr.write(`${result.warning}\n`);
      } catch (error) { failCommand(error); }
    });

  models.command('roles')
    .description('Show defaults by role and the transport for each surface')
    .option('--config <path>', 'TOML configuration file')
    .option('--profile <name>', 'Named profile')
    .option('--provider <name>', 'Provider for session roles; fixed transports are still shown')
    .option('--base-url <url>', 'Provider API base URL')
    .action((options: { config?: string; profile?: string; provider?: string; baseUrl?: string }) => {
      try {
        process.stdout.write(renderModelsRoles({ configPath: options.config, profile: options.profile, provider: options.provider, baseURL: options.baseUrl }));
      } catch (error) { failCommand(error); }
    });

  models.command('list')
    .description('Show the merged catalog and primary model')
    .option('--config <path>', 'TOML configuration file')
    .option('--profile <name>', 'Named profile')
    .action((options: { config?: string; profile?: string }) => {
      try {
        process.stdout.write(renderModelsList({
          ...(options.config ? { configPath: options.config } : {}),
          ...(options.profile ? { profile: options.profile } : {}),
        }));
      } catch (error) {
        failCommand(error);
      }
    });

  models.command('show')
    .argument('<model>', 'Name, alias or identifier')
    .description('Show the effective model details')
    .option('--config <path>', 'TOML configuration file')
    .option('--profile <name>', 'Named profile')
    .option('--provider <name>', 'Show the limits of the model at this provider')
    .option('--base-url <url>', 'Show the limits of the model at this address')
    .action((model: string, options: { config?: string; profile?: string; provider?: string; baseUrl?: string }) => {
      try {
        const baseURL = options.baseUrl ?? (options.provider
          ? savedLocalAddress(options.provider) ?? modelProviderEndpoint(canonicalModelProvider(options.provider))
          : detectConfiguredProvider()?.baseURL);
        process.stdout.write(renderModelShow(model, {
          ...(baseURL ? { baseURL } : {}),
          ...(options.config ? { configPath: options.config } : {}),
          ...(options.profile ? { profile: options.profile } : {}),
        }));
      } catch (error) {
        failCommand(error);
      }
    });

  return models;
}

function failCommand(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
