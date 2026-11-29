/**
 * `buddy models list|show`
 *
 * Lit le TOML existant. N'écrit rien. Sans `--config`, la fusion est celle
 * de la session : fichier utilisateur, puis `.codebuddy/config.toml` du
 * répertoire courant. `refresh` passe par l'inventaire fournisseur partagé.
 */

import { existsSync, readFileSync } from 'node:fs';
import { Command } from 'commander';

import {
  CatalogueConfigError,
  type CatalogueDocument,
  type CatalogueEntry,
  aliasMap,
  assertUserCatalogue,
  builtinCatalogueEntries,
  capabilityOverlays,
  mergeCatalogue,
  parseCatalogueConfig,
  resolveRole,
  selectionFromDocument,
} from '../config/model-catalogue.js';
import { findModelToolConfig, getModelToolConfig } from '../config/model-tools.js';
import { canonicalModelProvider, readModelsCache, refreshModels } from '../config/model-discovery-cache.js';
import { modelProviderEndpoint, resolveModelRole, MODEL_ROLE_NAMES } from '../config/model-role-resolver.js';
import { findRuntimeProvider } from '../providers/provider-catalog.js';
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
  if (options.configText !== undefined) return parseCatalogueConfig(options.configText, 'texte fourni');
  if (options.configPath) {
    if (!existsSync(options.configPath)) {
      throw new CatalogueConfigError(
        `fichier introuvable : ${options.configPath}. Créez-le, ou retirez --config.`,
      );
    }
    return parseCatalogueConfig(readFileSync(options.configPath, 'utf8'), options.configPath);
  }
  const env = options.env ?? process.env;
  return assertUserCatalogue(env, true) ?? parseCatalogueConfig('', 'texte fourni');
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
    contextWindow: extra?.contextWindow ?? base.contextWindow ?? 32768,
    maxOutputTokens: extra?.maxOutputTokens ?? base.maxOutputTokens ?? 4096,
    supportsReasoning: extra?.supportsReasoning ?? entry.reasoning ?? Boolean(base.supportsReasoning),
    supportsVision: extra?.supportsVision ?? entry.vision ?? Boolean(base.supportsVision),
    supportsToolCalls: extra?.supportsToolCalls ?? entry.tools ?? Boolean(base.supportsToolCalls),
  };
}

function origin(entry: CatalogueEntry, document: CatalogueDocument, field: string, integrated: boolean): string {
  const patch = document.models[entry.id];
  if (patch?.present.has(field)) return 'configuration';
  if (['reasoning', 'vision', 'tools'].includes(field) && Object.prototype.hasOwnProperty.call(entry, field)) return 'découverte';
  return integrated ? 'intégré' : 'repli';
}

export function renderModelsList(options: ModelsCommandIO = {}): string {
  const document = loadDocument(options);
  const entries = mergedEntries(document, options);
  const lines = [
    'mode: merge',
    `principal: ${resolveRole(document) ?? '(non fixé)'}`,
    'modèles:',
  ];
  const ids = Object.keys(entries).sort();
  for (const id of ids) {
    const entry = entries[id];
    if (!entry) continue;
    const user = document.models[id] ? 'surcharge' : builtinCatalogueEntries()[id] ? 'intégré' : 'découvert';
    const shown = shownCapabilities(entry, document);
    lines.push(`- ${id} [${user}] contexte=${shown.contextWindow}`);
  }
  return `${lines.join('\n')}\n`;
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
    throw new CatalogueConfigError(
      `« ${model} » est inconnu du catalogue. Déclarez-le dans [models.<nom>], ou choisissez un nom connu. Aucun autre modèle n'est affiché à sa place`,
    );
  }
  const shown = shownCapabilities(entry, document);
  const integrated = findModelToolConfig(entry.modelId || entry.id) !== null;
  const lines = [
    `id: ${entry.id}`,
    `contexte: ${shown.contextWindow} (${origin(entry, document, 'contextWindow', integrated)})`,
    `sortie: ${shown.maxOutputTokens} (${origin(entry, document, 'maxTokens', integrated)})`,
    `raisonnement: ${String(shown.supportsReasoning)} (${origin(entry, document, 'reasoning', integrated)})`,
    `vision: ${String(shown.supportsVision)} (${origin(entry, document, 'vision', integrated)})`,
    `outils: ${String(shown.supportsToolCalls)} (${origin(entry, document, 'tools', integrated)})`,
    `demandé: ${choice.requested}`,
    `source: ${choice.source}`,
  ];
  if (choice.provider) lines.push(`fournisseur: ${choice.provider}`);
  if (choice.baseUrl) lines.push(`url: ${choice.baseUrl}`);
  return `${lines.join('\n')}\n`;
}

export function renderModelsRoles(options: ModelsCommandIO = {}): string {
  const document = loadDocument(options);
  const env = options.env ?? process.env;
  const labels: Record<string, string> = { primary: 'principal', fast: 'rapide', companion: 'compagnon', reasoning: 'raisonnement' };
  const lines = MODEL_ROLE_NAMES.map(role => {
    const surface = role === 'companion' || role === 'video' || role === 'a2a' ? role : null;
    const provider = surface ? ROLE_COMPATIBILITY_FALLBACKS[surface].provider : options.provider;
    const baseURL = surface === 'video'
      ? env.CODEBUDDY_VIDEO_CLOUD_BASE_URL ?? modelProviderEndpoint('gemini', {})
      : surface ? modelProviderEndpoint(provider!, env) : options.baseURL;
    const explicit = surface === 'video' ? env.CODEBUDDY_VIDEO_CLOUD_MODEL
      : surface === 'a2a' ? env.A2A_BRIDGE_DEFAULT_MODEL : undefined;
    const decision = resolveModelRole(role, {
      env, document, provider, baseURL, explicit, profile: options.profile,
    });
    return `${labels[role] ?? role}: ${decision.model} [${decision.provider}; ${decision.source}] surface=${surface ? labels[surface] ?? surface : 'session (indicatif)'}`;
  });
  return `Défauts par rôle, hors options explicites d'appel ; rôles de session indicatifs.\n${lines.join('\n')}\n`;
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
        const provider = canonicalModelProvider(requested ?? process.env.CODEBUDDY_PROVIDER ?? 'grok');
        const baseURL = options.baseUrl ?? modelProviderEndpoint(provider);
        if (!baseURL) throw new Error(`URL de catalogue non configurée pour ${provider}. Utilisez --base-url.`);
        const entry = findRuntimeProvider(provider);
        const apiKey = entry?.apiKeyEnvKeys.map(key => process.env[key]?.trim()).find(Boolean);
        const result = await refreshModels({ provider, baseURL, apiKey, force: options.force });
        process.stdout.write(`${provider}: ${result.models.length} modèles [${result.source}]\ndate: ${result.updatedAt}\nTTL: ${result.ttlMs} ms\n`);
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
    .action((model: string, options: { config?: string; profile?: string }) => {
      try {
        process.stdout.write(renderModelShow(model, {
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
