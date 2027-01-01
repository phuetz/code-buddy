#!/usr/bin/env node
// First: record operator-only env vars before any .env is loaded (audit 2026-10-21, n° 1).
import './security/operator-env-capture.js';
import { loadProviderModelData } from './config/provider-model-data.js';
import { xaiOauthDefaultModel } from './config/xai-oauth-model.js';
import { getAnthropicModel } from './config/model-defaults.js';
import './cli/private-home-bootstrap.js';
import { isSecretBoundaryEnabled } from './security/runtime-secrets.js';
import { boundaryDiagnostic } from './security/secret-boundary.js';
import { getOllamaBaseUrl } from './utils/ollama-url.js';
import { getCodeBuddyProfilePath } from './utils/codebuddy-home.js';
import { getCodexProfileAuthPath } from './providers/codex-auth-file.js';
import { toHeadlessCost } from './utils/cost-tracker.js';
// Record startup time as early as possible
const STARTUP_TIME = Date.now();

import { initializeCliLocale, t } from './i18n/index.js';
initializeCliLocale();

import { Option, program } from "commander";
import { readFileSync } from "fs";
import * as nodeFs from "fs";
import { join, dirname, resolve as resolvePath } from "path";
import { stripVTControlCharacters } from 'node:util';

// Types for dynamically imported modules
import type { ChatCompletionMessageParam } from "openai/resources/chat";
import type { CustomAgentConfig } from "./agent/custom/custom-agent-loader.js";
import type { ChatEntry, CodeBuddyAgent } from "./agent/codebuddy-agent.js";
import type { RunStore } from "./observability/run-store.js";

import { fileURLToPath } from 'url';
import {
  addLazyCommandGroup,
  getNonInteractiveUnknownCommand,
  suggestCommand,
  removeCommands,
} from './cli/command-routing.js';
import { attachUnknownOptionHint } from './cli/unknown-option-hint.js';
import { parseListenPort, resolveListenPortSource } from './cli/listen-port.js';
import { detachHeadlessSwitchFromFollowingOption } from './cli/headless-argv.js';
import {
  hoistPermissionModeOption,
  installPermissionModeActionHook,
  parseCliPermissionMode,
  parseCliSecurityMode,
} from './cli/permission-mode-option.js';
import { preloadRequestedProfile } from './cli/preload-profile.js';
import { registerBackupCommand } from './commands/cli/backup-command.js';
import { registerSensoryCommand } from './commands/cli/sensory-command.js';
import { getConfigManager } from './config/toml-config.js';
import type { ModelAccess } from './providers/model-access.js';
import { getHiddenCliCommands } from './config/feature-surface.js';

// Read version from package.json
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageJson = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));
const launchCwd = process.cwd();

// Mark this process as running inside the Code Buddy CLI
process.env.CODEBUDDY_CLI = '1';
process.env.CODEBUDDY_CLI_VERSION = packageJson.version;

// Import logger statically since it's used throughout the file synchronously
import { logger, setInteractiveLogging } from "./utils/logger.js";
// Import graceful shutdown for clean application termination
import {
  initializeGracefulShutdown,
  getShutdownManager,
} from "./utils/graceful-shutdown.js";
import { sweepStaleCodebuddyTemp } from "./utils/disk-guard.js";
import { ensureUsableTmpdir } from "./utils/tmpdir-guard.js";

// A TMPDIR that names a missing directory breaks every temp file the agent's
// commands and tests create (ENOENT from mkdtemp). Repair it once, loudly.
{
  const tmpdirRepair = ensureUsableTmpdir();
  if (tmpdirRepair.action === 'created') {
    logger.warn(`TMPDIR ${tmpdirRepair.path} did not exist; created it so commands and tests can use temporary files.`);
  } else if (tmpdirRepair.action === 'unset') {
    logger.warn(`TMPDIR ${tmpdirRepair.path} is unusable (${tmpdirRepair.reason}); ignored for this session, temporary files go to the system default.`);
  }
}

/**
 * CLI output helper.
 *
 * Prior to the F4 cleanup this file used `console.*` ~97 times, which
 * violated the CLAUDE.md rule that production code must go through the
 * `logger` (tests spy on `logger.warn` for assertions). Wrapping behind
 * `cli.*` gives us:
 *   - Informational confirmations respect quiet mode. Warnings and errors
 *     always go directly to stderr.
 *   - `cli.stdout` → raw `process.stdout.write` for pipeable output
 *     (`buddy list-models`, `--output json`, tool results). These MUST
 *     stay on stdout because users pipe them into other tools; routing
 *     them through the logger would send them to stderr.
 */
const cli = {
  info: (msg: string) => {
    if (process.env.CODEBUDDY_QUIET !== 'true') process.stderr.write(msg + '\n');
  },
  warn: (msg: string) => process.stderr.write(msg + '\n'),
  error: (msg: string, err?: unknown) => {
    if (err !== undefined) {
      process.stderr.write(`${msg}: ${err instanceof Error ? err.message : String(err)}\n`);
    } else {
      process.stderr.write(msg + '\n');
    }
  },
  stdout: (msg: string) => process.stdout.write(msg + '\n'),
};

async function reportSubagentRecovery(message: string): Promise<void> {
  const notice = stripVTControlCharacters(message).replaceAll('\r', '\\r');
  if (process.stderr.isTTY && !getShutdownManager().isInShutdown()) {
    // Ink's console patch renders the notice without disturbing the live prompt.
    console.error(notice);
    return;
  }
  await new Promise<void>(resolve => process.stderr.write(`${notice}\n`, () => resolve()));
}

// CLI command modules are loaded lazily below (see registerLazyCommands)
// to avoid importing heavy transitive dependencies at startup.

// Startup timing (enabled via PERF_TIMING=true or DEBUG=true)
const PERF_TIMING = process.env.PERF_TIMING === 'true' || process.env.DEBUG === 'true';
const startupPhases: { name: string; time: number }[] = [];

function recordStartupPhase(name: string): void {
  if (!PERF_TIMING) return;
  startupPhases.push({ name, time: Date.now() - STARTUP_TIME });
}

function logStartupMetrics(setupDurationMs = 0): void {
  if (!PERF_TIMING || startupPhases.length === 0) return;
  cli.info('\n=== Startup Performance ===');
  cli.info(`Total time: ${Date.now() - STARTUP_TIME - setupDurationMs}ms (setup excluded: ${setupDurationMs}ms)`);
  cli.info('Phase breakdown:');
  for (const phase of startupPhases) {
    cli.info(`  ${phase.name}: ${phase.time}ms`);
  }
  cli.info('===========================\n');
}

recordStartupPhase('imports-start');

recordStartupPhase('imports-done');

// ============================================================================
// Lazy Import System - Defer heavy modules until needed
// ============================================================================

// Cached lazy imports - only loaded once when first accessed
const lazyModuleCache: Map<string, unknown> = new Map();

async function lazyLoad<T>(key: string, loader: () => Promise<T>): Promise<T> {
  if (lazyModuleCache.has(key)) {
    return lazyModuleCache.get(key) as T;
  }
  const startTime = PERF_TIMING ? Date.now() : 0;
  const module = await loader();
  if (PERF_TIMING) {
    const loadTime = Date.now() - startTime;
    if (loadTime > 50) { // Only log slow loads
      recordStartupPhase(`lazy:${key} (${loadTime}ms)`);
    }
  }
  lazyModuleCache.set(key, module);
  return module;
}

// Lazy imports for heavy modules - only loaded when needed
const lazyImport = {
  // UI modules - heavy, only needed for interactive mode
  React: () => lazyLoad('react', () => import("react")),
  ink: () => lazyLoad('ink', () => import("ink")),
  ChatInterface: () => lazyLoad('ChatInterface', () => import("./ui/components/ChatInterface.js").then(m => m.default)),

  // Core agent - heavy, needed for all operations
  CodeBuddyAgent: () => lazyLoad('CodeBuddyAgent', () => import("./agent/codebuddy-agent.js").then(m => m.CodeBuddyAgent)),

  // Utilities - medium weight
  ConfirmationService: () => lazyLoad('ConfirmationService', () => import("./utils/confirmation-service.js").then(m => m.ConfirmationService)),
  settingsManager: () => lazyLoad('settingsManager', () => import("./utils/settings-manager.js").then(m => m.getSettingsManager)),
  credentialManager: () => lazyLoad('credentialManager', () => import("./security/credential-manager.js").then(m => m.getCredentialManager)),

  // Commands - only loaded when their command is run
  initProject: () => lazyLoad('initProject', () => import("./utils/init-project.js")),
  contextLoader: () => lazyLoad('contextLoader', () => import("./context/context-loader.js")),
  renderers: () => lazyLoad('renderers', () => import("./renderers/index.js")),
  performance: () => lazyLoad('performance', () => import("./performance/index.js")),
  pluginManager: () => lazyLoad('pluginManager', () => import("./plugins/plugin-manager.js")),
  lazyLoader: () => lazyLoad('lazyLoader', () => import("./performance/lazy-loader.js")),

  // Settings hierarchy - loaded early for configuration
  settingsHierarchy: () => lazyLoad('settingsHierarchy', () => import('./config/settings-hierarchy.js').then(m => m.getSettingsHierarchy)),

  // Error handling - deferred until needed
  crashHandler: () => lazyLoad('crashHandler', () => import('./errors/crash-handler.js').then(m => m.getCrashHandler())),
  disposable: () => lazyLoad('disposable', () => import('./utils/disposable.js')),

  // Environment - load early but still lazy
};

// ============================================================================
// Minimal startup - defer everything possible
// ============================================================================

// Load environment variables lazily (but early)
let envLoaded = false;
async function ensureEnvLoaded(): Promise<void> {
  if (!envLoaded) {
    const { loadProjectEnv } = await import('./security/project-env.js');
    // Always load .env from the launch directory first so `--directory`
    // does not accidentally drop API keys from the caller workspace.
    loadProjectEnv(launchCwd);

    // If cwd changed after launch and has its own .env, load it too
    // (without overriding already-populated environment variables).
    if (process.cwd() !== launchCwd) {
      loadProjectEnv(process.cwd());
    }
    envLoaded = true;

    // Configure HTTP proxy from env vars (HTTP_PROXY, HTTPS_PROXY, NO_PROXY)
    try {
      const { configureProxy } = await import('./utils/proxy-support.js');
      configureProxy();
    } catch (_proxyErr) {
      // Proxy setup is optional — if the module fails to load, proceed without proxy
    }
  }
}

// Minimal logger for startup errors (no chalk dependency)
const startupLogger = {
  error: (msg: string, err?: unknown) => {
    cli.error(msg, err instanceof Error ? err.message : err);
  },
  warn: (msg: string) => cli.warn(msg),
};

// ============================================================================
// Process Signal Handlers - Using Graceful Shutdown Manager
// ============================================================================

// Initialize graceful shutdown system with 30s timeout
const _shutdownManager = initializeGracefulShutdown({
  timeoutMs: 30000, // 30 seconds max before force exit
  forceExitOnTimeout: true,
  showProgress: true,
});

// Startup janitor: remove our own stale /tmp scratch dirs left by crashed or
// SIGKILL'd runs (the durable backstop for the disk-leak class that caused the
// 2026-06-17 ENOSPC — see src/utils/disk-guard.ts). Age-gated; never throws.
// Skip for `--help` / `--version`: those processes exit immediately and the
// next durable command still sweeps.
const metaOnlyArgv = process.argv.slice(2);
const isMetaOnlyInvocation =
  metaOnlyArgv.length === 1 &&
  (metaOnlyArgv[0] === '--help' ||
    metaOnlyArgv[0] === '-h' ||
    metaOnlyArgv[0] === '--version' ||
    metaOnlyArgv[0] === '-V');
if (!isMetaOnlyInvocation) {
  sweepStaleCodebuddyTemp();
}

// Note: SIGINT, SIGTERM, SIGHUP are now handled by GracefulShutdownManager
// The manager will:
// 1. Wait for pending operations to complete
// 2. Save session state
// 3. Restore terminal
// 4. Close MCP connections
// 5. Close database connections
// 6. Flush logs
// 7. Exit cleanly (or force exit after timeout)

// Handle uncaught exceptions with crash recovery
process.on("uncaughtException", async (error) => {
  let crashFile: string | null = null;
  try {
    const crashHandler = await lazyImport.crashHandler();
    crashFile = crashHandler.handleCrash(error, "Uncaught exception");
  } catch (_err) {
    // Intentionally ignored: crash handler itself may fail during fatal error recovery
  }

  startupLogger.error("\nUnexpected error occurred:", error);
  if (crashFile) {
    startupLogger.error(`\nCrash context saved to: ${crashFile}`);
    startupLogger.error("You can resume your session with: buddy --resume");
  }

  // Use graceful shutdown with error exit code
  try {
    await getShutdownManager().shutdown({ exitCode: 1, showProgress: false });
  } catch (_err) {
    // Intentionally ignored: shutdown itself failed, force exit as last resort
    process.exit(1);
  }
});

process.on("unhandledRejection", async (reason, _promise) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  let crashFile: string | null = null;
  try {
    const crashHandler = await lazyImport.crashHandler();
    crashFile = crashHandler.handleCrash(error, "Unhandled rejection");
  } catch (_err) {
    // Intentionally ignored: crash handler itself may fail during fatal error recovery
  }

  startupLogger.error("\nUnhandled promise rejection:", error);
  if (crashFile) {
    startupLogger.error(`\nCrash context saved to: ${crashFile}`);
    startupLogger.error("You can resume your session with: buddy --resume");
  }

  // Use graceful shutdown with error exit code
  try {
    await getShutdownManager().shutdown({ exitCode: 1, showProgress: false });
  } catch (_err) {
    // Intentionally ignored: shutdown itself failed, force exit as last resort
    process.exit(1);
  }
});

// ============================================================================
// Settings and Credential Loading - Now async with lazy imports
// ============================================================================

// Ensure user settings are initialized and hierarchy is loaded
async function ensureUserSettingsDirectory(): Promise<void> {
  try {
    const getSettingsManager = await lazyImport.settingsManager();
    const manager = getSettingsManager();
    // This will create default settings if they don't exist
    manager.loadUserSettings();
  } catch (_err) {
    logger.debug('Failed to initialize user settings directory', { error: _err });
  }

  // Load the 3-level settings hierarchy:
  //   ~/.codebuddy/settings.json  <  .codebuddy/settings.json  <  .codebuddy/settings.local.json
  try {
    const getSettingsHierarchy = await lazyImport.settingsHierarchy();
    const hierarchy = getSettingsHierarchy();
    hierarchy.loadAllLevels();
    logger.debug('Settings hierarchy loaded successfully');
  } catch (_err) {
    logger.debug('Failed to load settings hierarchy', { error: _err });
  }
}

// Detected provider configuration — moved to `src/utils/provider-detector.ts`
// (Phase d.25) so it can be unit-tested in isolation. Re-exported here
// for the rest of this file's call sites.
import type { DetectedProvider } from './utils/provider-detector.js';

// Legacy inline implementation kept commented for git-archaeology only.
function _detectProviderFromEnvLegacy(): DetectedProvider | null {
  // Priority order (mirror of src/fleet/peer-chat-client-factory.ts —
  // explicit user intent first, then local, then cloud env keys):
  //   0. CODEBUDDY_PROVIDER override (always wins when set + valid)
  //   1. ChatGPT OAuth credentials present (~/.codebuddy/codex-auth.json) —
  //      explicit "I logged in" act, beats ambient OLLAMA_HOST
  //   2. OLLAMA_HOST    → ollama (local, free, unlimited)
  //   3. GROK_API_KEY   → grok / OpenAI-compat
  //   4. GEMINI/GOOGLE  → gemini
  //   5. OPENAI         → openai
  //   6. ANTHROPIC      → anthropic

  const override = process.env.CODEBUDDY_PROVIDER?.toLowerCase();

  // ChatGPT subscription auth — explicit login wins over ambient
  // env-detected providers. User who ran `buddy login chatgpt` recently
  // expects subsequent calls to route through their ChatGPT plan, not
  // get hijacked by an OLLAMA_HOST set in their shell rc weeks ago.
  // Inline the file-existence check rather than importing codex-oauth
  // (this function is sync; the module is async-safe).
  if (override === 'chatgpt' || !override) {
    try {
      const fs = nodeFs;
      const authPath = getCodexProfileAuthPath();
      if (fs.existsSync(authPath)) {
        const raw = fs.readFileSync(authPath, 'utf-8').trim();
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed?.tokens?.access_token) {
          return {
            provider: 'chatgpt',
            apiKey: 'oauth-chatgpt', // sentinel consumed by CodeBuddyClient
            baseURL: 'https://chatgpt.com/backend-api/codex',
            defaultModel: process.env.CHATGPT_MODEL || loadProviderModelData().chatgpt.defaultModel,
          };
        }
      }
    } catch (err) {
      logger.debug('Ignoring unreadable ChatGPT OAuth credentials during provider detection', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if ((override === 'ollama' || (!override && process.env.OLLAMA_HOST))) {
    let host = getOllamaBaseUrl();
    if (!/^https?:\/\//i.test(host)) host = `http://${host}`;
    if (!host.endsWith('/v1')) host = host.replace(/\/+$/, '') + '/v1';
    return {
      provider: 'ollama',
      apiKey: 'ollama', // placeholder — Ollama OpenAI-compat ignores it
      baseURL: host,
      defaultModel: process.env.GROK_MODEL || process.env.OLLAMA_MODEL || loadProviderModelData().ollama.defaultModel,
    };
  }

  if (
    (override === 'grok' || override === 'xai') ||
    (!override && (process.env.GROK_API_KEY || process.env.XAI_API_KEY))
  ) {
    return {
      provider: 'grok',
      apiKey: process.env.GROK_API_KEY || process.env.XAI_API_KEY || '',
      baseURL: process.env.GROK_BASE_URL || 'https://api.x.ai/v1',
      defaultModel: process.env.GROK_MODEL || loadProviderModelData().grok.defaultModel,
    };
  }

  if (
    (override === 'gemini' || override === 'google') ||
    (!override && (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY))
  ) {
    return {
      provider: 'gemini',
      apiKey: process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta',
      defaultModel: process.env.GEMINI_MODEL || loadProviderModelData().gemini.defaultModel,
    };
  }

  if (process.env.OPENAI_API_KEY) {
    return {
      provider: 'openai',
      apiKey: process.env.OPENAI_API_KEY,
      baseURL: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      defaultModel: process.env.OPENAI_MODEL || loadProviderModelData().openai.defaultModel,
    };
  }

  if (process.env.ANTHROPIC_API_KEY) {
    return {
      provider: 'anthropic',
      apiKey: process.env.ANTHROPIC_API_KEY,
      baseURL: 'https://api.anthropic.com/v1',
      defaultModel: getAnthropicModel(),
    };
  }

  return null;
}

// Cache detected provider
let cachedProvider: DetectedProvider | null | undefined = undefined;

async function getDetectedProvider(): Promise<DetectedProvider | null> {
  if (cachedProvider !== undefined) return cachedProvider;

  await ensureEnvLoaded();
  const { detectWithSavedAddress } = await import('./utils/configured-provider.js');
  cachedProvider = detectWithSavedAddress();

  // xAI subscription login (`buddy login xai`). Token load + refresh is async,
  // so it can't live in the sync env detector. A valid login takes precedence
  // over an ambient local/env provider (mirrors ChatGPT-login precedence) — but
  // ONLY when the token actually resolves, so a stale login never strands a
  // working provider. Without this, `buddy login xai` stored tokens the runtime
  // never consumed.
  {
    const xaiOverride = process.env.CODEBUDDY_PROVIDER?.toLowerCase();
    const xaiWanted =
      xaiOverride === 'xai' ||
      (!xaiOverride &&
        cachedProvider?.provider !== 'chatgpt' &&
        !process.env.GROK_API_KEY &&
        !process.env.XAI_API_KEY);
    if (xaiWanted) {
      try {
        const { hasXaiCredentials, getValidXaiAccessToken, XAI_OAUTH_BASE_URL } = await import(
          './providers/xai-oauth.js'
        );
        if (hasXaiCredentials()) {
          const token = await getValidXaiAccessToken();
          if (token) {
            cachedProvider = {
              provider: 'grok',
              apiKey: token,
              baseURL: XAI_OAUTH_BASE_URL,
              // Subscription default lives in provider-models.json (xai-oauth).
              // GROK_MODEL overrides it. A metered key still uses the grok entry.
              defaultModel: xaiOauthDefaultModel(),
            };
          } else {
            logger.warn('xAI login found but no valid access token — run `buddy login xai` again.');
          }
        }
      } catch (err) {
        logger.debug('xAI login resolution skipped', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // Honor an onboarded LOCAL provider (Ollama / LM Studio) persisted to
  // user-settings.json by `buddy onboard`. Env detection only inspects
  // OLLAMA_HOST/oauth files, so a user who completed the wizard and picked
  // Ollama would otherwise dead-end on "No provider configured" on the next
  // run — local providers legitimately carry no API key, so the guard that
  // keys off apiKey presence misfires. Cloud/env providers are matched first
  // above, so this only triggers when nothing else resolved.
  if (!cachedProvider) {
    cachedProvider = await detectOnboardedLocalProvider();
  }

  if (cachedProvider) {
    logger.info(`Auto-detected provider: ${cachedProvider.provider}`);
  }

  return cachedProvider;
}

/** Preserve an explicitly configured local runtime on nonstandard ports. */
async function getSessionLoggingProvider(client: { getCurrentProvider(): string; getBaseURL(): string }): Promise<string> {
  const active = client.getCurrentProvider();
  if (active !== 'custom') return active;
  const configured = await getDetectedProvider();
  return configured?.baseURL?.replace(/\/+$/, '') === client.getBaseURL().replace(/\/+$/, '')
    ? configured.provider
    : active;
}

/**
 * Resolve an onboarded local provider (Ollama / LM Studio) from
 * user-settings.json. Returns a detection with a placeholder API key (local
 * OpenAI-compatible servers ignore it) so the downstream "no provider" guard
 * passes and the persisted baseURL/model are used.
 */
async function detectOnboardedLocalProvider(): Promise<DetectedProvider | null> {
  try {
    const getSettingsManager = await lazyImport.settingsManager();
    const settings = getSettingsManager().loadUserSettings();
    const { resolveOnboardedLocalProvider } = await import('./utils/onboarded-local-provider.js');
    return resolveOnboardedLocalProvider(settings);
  } catch (_error) {
    return null;
  }
}

interface LaunchOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

/**
 * Provider, model, address and key of this launch, decided together. Every entry
 * point calls it: none looks for a key or an address by itself. The rules are in
 * `resolveModelAccess`; this only collects what the machine and the user say.
 */
async function launchAccess(options: LaunchOptions): Promise<ModelAccess> {
  await ensureEnvLoaded();
  const { configuredConnection, loginOf, withLocalAddress } = await import('./providers/launch-connection.js');
  const { isSameDestination } = await import('./providers/key-destination.js');
  const written = configuredConnection();
  const hasEnvModel = Boolean(process.env.CODEBUDDY_MODEL || process.env.GROK_MODEL);
  const model = await loadModel(options.model ?? (hasEnvModel ? undefined : written.model), options.baseUrl || written.baseURL, options.baseUrl ? undefined : written.provider);
  const alias = startupAliasDecision;
  const named = alias?.provider || alias?.baseUrl ? withLocalAddress({ provider: alias.provider, baseURL: alias.baseUrl }) : written;

  // The OAuth-aware variant, NOT the sync one: naming a model on the command
  // line must not throw away a subscription login. The sync resolver is blind
  // to `buddy login xai`, so `--model grok-4.3` used to fall back to an
  // ambient XAI_API_KEY — dead, in the case measured on 2026-09-02.
  const forModel = options.model && !options.apiKey && !options.baseUrl && !named.baseURL && !named.provider
    ? await (
        await import('./commands/llm-provider-resolution.js')
      ).resolveCommandProviderWithOAuth({ explicitModel: options.model })
    : null;
  const detected = await getDetectedProvider();
  const { findRuntimeProvider } = await import('./providers/provider-catalog.js');
  const address = options.baseUrl || named.baseURL;
  const isChosen = ['cli', 'env', 'profile', 'user'].includes(alias?.source ?? '')
    || (findRuntimeProvider(detected?.provider)?.authMode === 'local' && (!address || isSameDestination(address, detected?.baseURL)));
  const { resolveModelAccess } = await import('./providers/model-access.js');
  const { readSavedKey } = await import('./config/saved-key.js');
  const access = resolveModelAccess({
    model: isChosen ? model : undefined,
    flags: { apiKey: options.apiKey, baseURL: options.baseUrl },
    named,
    found: forModel ? { ...forModel, provider: forModel.providerLabel } : detected,
    login: await loginOf(named.provider),
    saved: readSavedKey(),
  });
  if ((access.source === 'local' || findRuntimeProvider(access.provider)?.id === 'ollama') && access.baseURL && !process.env.OLLAMA_HOST) {
    // An Ollama found there is declared, so that the rest of the process knows it.
    const { ollamaEndpointOrigin, resolveOllamaEndpoint } = await import('./codebuddy/providers/ollama-native-transport.js');
    if (await resolveOllamaEndpoint(access.baseURL)) process.env.OLLAMA_HOST = ollamaEndpointOrigin(access.baseURL) ?? access.baseURL;
  }
  if (isChosen) (await import('./config/named-models.js')).rememberNamedModel(model);
  // When the name chose the connection (`forModel`), it was said there.
  if (options.model?.trim() && !forModel && access.apiKey) {
    const { connectionAt, namedModelWarning } = await import('./config/session-model.js');
    const warning = namedModelWarning(model ?? options.model, access.provider ?? connectionAt(access.baseURL), access.baseURL);
    if (warning) cli.warn(`Warning: ${warning}`);
  }
  return { ...access, ...(model ? { model } : {}) };
}

/** Save what the command line gave: a key never goes without its address. */
async function saveCommandLineSettings(options: LaunchOptions, access: ModelAccess): Promise<void> {
  try {
    const { isDirectChatGptBaseURL } = await import('./codebuddy/client.js');
    const address = options.baseUrl || access.baseURL;
    if (!address || !/^https?:/i.test(address) || isDirectChatGptBaseURL(address)) {
      cli.warn('⚠️ Key not saved: this session uses a subscription. Add --base-url to say which address the key is for.');
      return;
    }
    const { saveKeyAndAddress } = await import('./config/saved-key.js');
    const refusal = saveKeyAndAddress(options.apiKey, options.baseUrl, address);
    if (refusal) {
      cli.warn(`⚠️ ${refusal}`);
      return;
    }
    if (options.apiKey) {
      const credentials = (await lazyImport.credentialManager())();
      if (credentials.getSecurityStatus().encryptionEnabled) {
        cli.info("✅ API key saved securely (encrypted) to ~/.codebuddy/credentials.enc");
      } else {
        cli.info("✅ API key saved to ~/.codebuddy/credentials.enc");
        cli.error("⚠️ Consider enabling encryption for better security");
      }
    }
    cli.info(`✅ Base URL saved to ~/.codebuddy/user-settings.json: ${address}`);
  } catch (error) {
    cli.warn(
      `⚠️ Could not save settings to file: ${error instanceof Error ? error.message : "Unknown error"}`,
    );
  }
}

/** Providers served by a local OpenAI-compatible runtime (no cloud model catalog). */

// Load model from detected provider or user settings.
// Une seule chaîne : resolveStartupModel. Le `--model` de l'appelant y entre
// en premier. Sans choix explicite, le active_model du fichier généré ne
// masque pas le fournisseur détecté. Ollama garde sa sonde ensuite.
let startupAliasDecision: {
  model: string | null;
  source: string;
  provider?: string;
  baseUrl?: string;
} | null = null;

/** `address`: the one the user names; an Ollama found elsewhere has no say in its model. */
async function loadModel(cliModel?: string, address?: string, namedProvider?: string): Promise<string | undefined> {
  await ensureEnvLoaded();
  try {
    const catalogue = await import('./config/model-catalogue.js');
    catalogue.loadAndActivateUserCatalogue(process.env, true);
  } catch (error) {
    const { CatalogueConfigError } = await import('./config/model-catalogue.js');
    if (error instanceof CatalogueConfigError) {
      cli.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const found = await getDetectedProvider();
  const { findRuntimeProvider } = await import('./providers/provider-catalog.js');
  const { modelProviderEndpoint } = await import('./config/model-role-resolver.js');
  const { connectionAt, launchModel, resolveSessionModel } = await import('./config/session-model.js');
  const own = launchModel(findRuntimeProvider(namedProvider)?.id ?? (address ? connectionAt(address) : undefined), found?.provider);
  const target = findRuntimeProvider(own.provider);
  const detected = target && target.id !== found?.provider
    ? { provider: target.id, defaultModel: target.defaultModel, baseURL: address || modelProviderEndpoint(target.id) || target.defaultBaseURL }
    : found;
  let explicitOllamaModel: string | undefined;
  // Catalogue TOML. Une configuration illisible s'arrête ici : on ne continue
  // pas avec un autre modèle.
  try {
    const decision = resolveSessionModel({
      argv: process.argv, cli: cliModel, env: process.env, allowUserHome: true,
      settingsModel: own.settingsModel, savedProvider: own.savedProvider, isSavedChoice: own.isSavedChoice, detected, baseURL: detected?.baseURL,
    });
    startupAliasDecision = decision;
    if ('probe' in decision) explicitOllamaModel = decision.model ?? undefined;
    else if (decision.model) return decision.model;
    startupAliasDecision = null;
  } catch (error) {
    const { CatalogueConfigError } = await import('./config/model-catalogue.js');
    if (error instanceof CatalogueConfigError) {
      cli.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  // 2. Local runtime (Ollama): resolve to a model that is ACTUALLY installed,
  //    never a stale cloud slug. Detection sets `defaultModel` to the advertised
  //    onboarding tag (e.g. `qwen2.5-coder:7b`), but a fresh box rarely has that
  //    exact tag pulled — sending it (or a leftover `grok-code-fast-1` from
  //    settings) yields a cryptic `404 model not found`. Probe the server's tags
  //    and pick a real one; if none is installed / the server is down, fail with
  //    a clear `ollama pull …` hint. This is the "$0 local" onboarding path, so
  //    it must never dead-end on a Grok 404. Only triggers for local runtimes,
  //    so cloud/no-provider behavior stays byte-identical.
  const { isSameDestination } = await import('./providers/key-destination.js');
  if (detected && detected.provider === 'ollama' && (!address || isSameDestination(address, detected.baseURL))) {
    const { resolveInstalledOllamaModel, buildOllamaPullHint } = await import(
      './providers/local-model-resolver.js'
    );
    const requested = explicitOllamaModel || detected.defaultModel;
    const resolution = await resolveInstalledOllamaModel({
      baseURL: detected.baseURL,
      requested,
      strict: Boolean(explicitOllamaModel),
    });
    if (explicitOllamaModel && resolution.substitutionRefused) {
      const { strictModelRefusalMessage } = await import('./providers/local-model-resolver.js');
      cli.error(strictModelRefusalMessage(explicitOllamaModel, resolution.installed));
      process.exit(1);
    }
    if (resolution.model) return resolution.model;
    const hint = buildOllamaPullHint({
      baseURL: detected.baseURL,
      reachable: resolution.reachable,
      requested,
    });
    const { shouldBypassUnreachableLocalPreflight } = await import(
      './providers/provider-failover-policy.js'
    );
    if (shouldBypassUnreachableLocalPreflight()) {
      cli.warn(
        `${hint}\nDeclared provider failover is enabled; continuing so chat() can try the backup chain.`,
      );
      return requested || detected.defaultModel;
    }
    cli.error(hint);
    process.exit(1);
  }

  return detected?.defaultModel;
}

/**
 * Active-LLM auto-failover. `CODEBUDDY_LLM_FAILOVER` is a deprecated alias of
 * `CODEBUDDY_PROVIDER_FALLBACK` — both take the declared client path. When no
 * `CODEBUDDY_FALLBACK_CHAIN` is set, the authenticated registry is injected as
 * the candidate list (resilience order by default).
 */
async function applyActiveLlmFailover(
  agent: import('./agent/codebuddy-agent.js').CodeBuddyAgent,
): Promise<void> {
  try {
    const { getConfigManager } = await import('./config/toml-config.js');
    const { isDeclaredProviderFallbackEnabled, isFailoverLocalOnly, warnLegacyLlmFailoverAlias } = await import(
      './providers/provider-failover-policy.js'
    );
    const llmCfg = getConfigManager().getConfig().llm;
    warnLegacyLlmFailoverAlias();
    const enabled = isDeclaredProviderFallbackEnabled() || Boolean(llmCfg?.enabled);
    if (!enabled) return;
    if (process.env.CODEBUDDY_FALLBACK_CHAIN) {
      logger.info('Active-LLM failover: CODEBUDDY_FALLBACK_CHAIN wins over the registry list');
      return;
    }

    const primary = await getDetectedProvider();
    const { buildActiveLlmRegistry } = await import('./providers/active-llm-registry.js');
    const orderEnv = process.env.CODEBUDDY_LLM_ORDER as
      | 'resilience'
      | 'free-first'
      | 'manual'
      | undefined;
    const registry = await buildActiveLlmRegistry({
      primary: primary
        ? {
            provider: primary.provider,
            apiKey: primary.apiKey,
            baseURL: primary.baseURL,
            model: primary.defaultModel,
          }
        : undefined,
      policy: orderEnv || llmCfg?.order || 'resilience',
      manualOrder: llmCfg?.manualOrder,
      localOnly: Boolean(llmCfg?.local_only) || isFailoverLocalOnly(),
    });
    if (registry.fallbacks.length > 0) {
      agent.getClient().setRuntimeFallbackProviders(registry.fallbacks);
      logger.info(
        `Active-LLM failover: ${primary?.provider ?? '?'} → ${registry.fallbacks
          .map((f) => f.provider)
          .join(' → ')}`,
      );
    }
  } catch (err) {
    logger.debug('Active-LLM failover setup skipped', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function finalizeHeadlessRun(code: number): Promise<void> {
  const flushStreamWithTimeout = async (
    stream: NodeJS.WriteStream,
    timeoutMs: number = 250
  ): Promise<void> => {
    // An empty flush write can raise EPIPE even when nothing is buffered.
    if (stream.writableLength === 0) return;
    await Promise.race([
      new Promise<void>((resolve) => {
        try {
          stream.write('', () => resolve());
        } catch (_error) {
          resolve();
        }
      }),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  };

  try {
    const { disposeAll } = await import('./utils/disposable.js');
    await disposeAll();
  } catch (error) {
    logger.debug('Headless cleanup skipped', { error: String(error) });
  }

  try {
    const { getLogger } = await import('./utils/logger.js');
    getLogger().close();
  } catch (_error) {
    // Ignore logger shutdown errors during process exit.
  }

  // Explicitly stop singleton file watchers that keep headless runs alive.
  try {
    const { resetSkillRegistry } = await import('./skills/registry.js');
    resetSkillRegistry();
  } catch (_error) {
    // Ignore skill registry shutdown errors.
  }
  try {
    const { resetIdentityManager } = await import('./identity/identity-manager.js');
    resetIdentityManager();
  } catch (_error) {
    // Ignore identity manager shutdown errors.
  }
  try {
    const { resetSettingsHierarchy } = await import('./config/settings-hierarchy.js');
    resetSettingsHierarchy();
  } catch (_error) {
    // Ignore settings hierarchy shutdown errors.
  }

  // Best-effort close of global HTTP agents to reduce socket-close races on Windows.
  try {
    const { globalAgent: httpGlobalAgent } = await import('node:http');
    const { globalAgent: httpsGlobalAgent } = await import('node:https');
    httpGlobalAgent.destroy();
    httpsGlobalAgent.destroy();
  } catch (_error) {
    // Ignore HTTP agent shutdown errors.
  }

  // Flush stdout/stderr before forcing exit.
  // In some piped/embedded contexts, write callbacks can stall indefinitely.
  await flushStreamWithTimeout(process.stdout);
  await flushStreamWithTimeout(process.stderr);

  if (!process.stdin.destroyed) {
    process.stdin.pause();
  }

  const handles = ((process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() || []);
  for (const handle of handles) {
    if (handle === process.stdout || handle === process.stderr || handle === process.stdin) {
      continue;
    }
    try {
      const h = handle as {
        constructor?: { name?: string };
        unref?: () => void;
        close?: () => void;
      };
      h.unref?.();
      if (h.constructor?.name === 'FSWatcher') {
        h.close?.();
      }
    } catch (_error) {
      // Ignore per-handle unref failures.
    }
  }

  if (process.env.CODEBUDDY_DEBUG_HANDLES === '1') {
    const activeHandles = ((process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() || [])
      .map((h) => {
        const handle = h as {
          constructor?: { name?: string };
          unref?: () => void;
          close?: () => void;
          _path?: string;
          path?: string;
          _filename?: string;
          filename?: string;
        };
        return {
          type: handle.constructor?.name || 'Unknown',
          hasUnref: typeof handle.unref === 'function',
          hasClose: typeof handle.close === 'function',
          path: handle._path || handle.path || handle._filename || handle.filename,
        };
      });
    const activeRequests = ((process as unknown as { _getActiveRequests?: () => unknown[] })._getActiveRequests?.() || [])
      .map((r) => (r as { constructor?: { name?: string } })?.constructor?.name || 'Unknown');
    logger.debug('Active handles before headless return', {
      count: activeHandles.length,
      handles: activeHandles,
      activeRequestsCount: activeRequests.length,
      activeRequests,
    });
  }

  process.exitCode = code;
  const fallbackExitTimer = setTimeout(() => {
    process.exit(code);
  }, 1500);
  fallbackExitTimer.unref();
  return;
}

async function loadCustomAgentForCli(
  agentName: string | undefined,
  announce: boolean,
): Promise<CustomAgentConfig | null> {
  if (!agentName) return null;

  const { getCustomAgentLoader } = await import("./agent/custom/custom-agent-loader.js");
  const loader = getCustomAgentLoader();
  const agentConfig = loader.getAgent(agentName);

  if (!agentConfig) {
    cli.error(`Agent not found: ${agentName}`);
    const agents = loader.listAgents();
    if (agents.length > 0) {
      cli.error('\nAvailable agents:');
      agents.forEach(a => cli.error(`   - ${a.id}`));
    }
    process.exit(1);
  }

  if (announce) {
    cli.info(`Using agent: ${agentConfig.name}`);
  }
  const { setActiveCustomAgentRuntime } = await import('./agent/custom/custom-agent-runtime.js');
  setActiveCustomAgentRuntime(agentConfig);
  return agentConfig;
}

async function applyCustomAgentToolFilter(agentConfig: CustomAgentConfig): Promise<void> {
  const { hasCustomAgentToolFilter, buildCustomAgentToolFilter } = await import('./agent/custom/custom-agent-tool-filter.js');
  if (!hasCustomAgentToolFilter(agentConfig)) return;

  const { getToolFilter, setToolFilter } = await import('./utils/tool-filter.js');
  const { getBuiltinToolNames } = await import('./codebuddy/tools.js');
  setToolFilter(buildCustomAgentToolFilter(agentConfig, getToolFilter(), getBuiltinToolNames()));
}

// Headless mode processing function
/** Root-command prompt options forwarded to the headless agent. */
interface HeadlessSystemPromptOptions {
  systemPromptId?: string;
  systemPromptOverride?: string;
  systemPromptFile?: string;
  appendSystemPrompt?: string;
  appendSystemPromptFile?: string;
}

async function processPromptHeadless(
  prompt: string,
  apiKey: string,
  baseURL?: string,
  model?: string,
  maxToolRounds?: number,
  selfHealEnabled: boolean = true,
  outputFormat: string = 'json',
  outputLastMessagePath?: string,
  outputSchemaPath?: string,
  agentName?: string,
  explicitModel: boolean = false,
  systemPromptOptions: HeadlessSystemPromptOptions = {},
): Promise<number> {
  const previousDisableMCP = process.env.CODEBUDDY_DISABLE_MCP;
  const previousHeadless = process.env.CODEBUDDY_HEADLESS;
  const startedAt = Date.now();
  let agent: CodeBuddyAgent | undefined;
  let interactionLogger: import('./logging/interaction-logger.js').InteractionLogger | null = null;
  let runStore: RunStore | undefined;
  let runId: string | undefined;
  let runStatus: 'completed' | 'failed' = 'failed';
  let liveEvents: import('./cli/headless-live-events.js').HeadlessLiveEvents | undefined;
  // Headless defaults MCP OFF (startup cost / determinism), but respect an
  // explicit opt-in so `CODEBUDDY_DISABLE_MCP=false buddy -p …` can use MCP
  // servers (e.g. the Code Explorer / code-explorer bridge, or the benchmark's
  // "with graph" condition). Mirrors the opt-in pattern in goal-cli.ts.
  process.env.CODEBUDDY_DISABLE_MCP = process.env.CODEBUDDY_DISABLE_MCP ?? 'true';
  process.env.CODEBUDDY_HEADLESS = 'true';
  // The collector prints the user result; technical diagnostics stay in the file.
  setInteractiveLogging(true);
  process.env.CODEBUDDY_HEADLESS_ONESHOT = 'true';
  const {
    findUnexecutedProseToolCall,
    formatChatOnlyHeadlessWarning,
    formatEmptyHeadlessResponseError,
    isHeadlessFinalResponseEmpty,
    resolveHeadlessTurnExitCode,
  } = await import('./cli/headless-options.js');
  const { validateOutputText } = await import('./utils/output-schema-validator.js');
  const { writeFileAtomic } = await import('./utils/atomic-write.js');

  try {
    const customAgentConfig = await loadCustomAgentForCli(agentName, false);
    const modelToUse = customAgentConfig?.model ?? model;
    const CodeBuddyAgent = await lazyImport.CodeBuddyAgent();
    // --resume / --continue : le projet de la session reprise fait foi pour
    // [middleware] et la stratégie, pas le répertoire d'où la commande part.
    const { getSessionStore: getHeadlessSessionStore } = await import('./persistence/session-store.js');
    const resumeStore = getHeadlessSessionStore();
    const resumeId = resumeStore.isEphemeral() ? null : resumeStore.getCurrentSessionId();
    const resumeSession = resumeId ? await resumeStore.loadSession(resumeId) : null;
    const projectDir = resumeSession?.workingDirectory || process.cwd();
    // Stratégie opt-in : elle ne comble que l'absence de --max-tool-rounds et de
    // [middleware].max_turns. Désactivée, l'overlay est vide.
    const { resolveStrategyOverlay, applyStrategyCostCap } = await import('./agent/self-improvement/strategy-runtime.js');
    const strategy = resolveStrategyOverlay('headless', { maxToolRounds }, { workDir: projectDir });
    const { loadExplicitMiddlewareLimits } = await import('./config/middleware-limits.js');
    const tomlLimits = loadExplicitMiddlewareLimits({ cwd: projectDir });
    // Seul --max-tool-rounds (ou la stratégie, faute de fichier) passe au
    // constructeur : max_turns du fichier reste au rang du fichier.
    const callerRounds = maxToolRounds ?? (tomlLimits.maxTurns === undefined ? strategy.maxToolRounds : undefined);
    const rounds = maxToolRounds ?? tomlLimits.maxTurns ?? strategy.maxToolRounds;
    if (strategy.strategyId && strategy.strategyId !== 'baseline') {
      const cost = applyStrategyCostCap(strategy);
      logger.info(
        `Execution strategy ${strategy.strategyId} in force (rounds ${rounds ?? 'historical'}, cost cap ${cost.maxCostUsd !== undefined ? `$${cost.maxCostUsd}` : 'explicit'}, ${strategy.systemPromptAppend ? 'with' : 'no'} directives)`,
      );
    }
    // --system-prompt-override/-file et --append-system-prompt/-file : un
    // fichier absent ou un mélange remplacer+ajouter échoue ici plutôt que de
    // laisser partir le prompt par défaut sans les consignes demandées.
    const { resolveCliSystemPrompt, joinSystemPromptAppends } = await import('./services/system-prompt-override.js');
    const cliSystemPrompt = resolveCliSystemPrompt(systemPromptOptions);
    agent = new CodeBuddyAgent(
      apiKey,
      baseURL,
      modelToUse,
      callerRounds,
      true,
      systemPromptOptions.systemPromptId,
      // Nouvelle session : undefined, comme avant (cwd du processus).
      resumeSession?.workingDirectory || undefined,
      joinSystemPromptAppends(strategy.systemPromptAppend, cliSystemPrompt.append),
      cliSystemPrompt.replace,
      { explicitModel: explicitModel && !customAgentConfig?.model, reportSubagentRecovery },
    );
    await applyActiveLlmFailover(agent);
    logger.info(`Selected model: ${agent.getCurrentModel()}`);

    // A chat-only model silently loses every tool: say so before it answers.
    const chatOnlyWarning = formatChatOnlyHeadlessWarning(agent.getCurrentModel(), process.env);
    if (chatOnlyWarning) process.stderr.write(chatOnlyWarning + '\n');

    // A headless prompt is a real session unless --ephemeral was selected.
    // The timeline hook is installed by the agent constructor and resolves the
    // current session lazily at turn completion, so the session must exist
    // before the first message is processed.
    const sessionStore = agent.getSessionStore();
    if (!sessionStore.isEphemeral()) {
      // GK29: --resume/--continue hydrate the persisted session in headless mode; GK28: the run
      // record keeps the session's working directory for `buddy run show`.
      const existingId = sessionStore.getCurrentSessionId();
      const existing = existingId ? await sessionStore.loadSession(existingId) : null;
      if (existing) {
        agent.hydratePersistedSession(existing);
      } else {
        const fallback = prompt.replace(/\s+/gu, ' ').trim().slice(0, 80) || 'Headless session';
        const { generateSessionTitle } = await import('./utils/conversation-title.js');
        await sessionStore.createSession(await generateSessionTitle(prompt, fallback), modelToUse);
      }
      // Opt-in retention runs once the current session is selected, so it is never pruned.
      const { applySessionRetention } = await import('./persistence/session-retention.js');
      await applySessionRetention(sessionStore);
      const sessionId = sessionStore.getCurrentSessionId();
      if (sessionId) {
        const current = existing ?? (await sessionStore.loadSession(sessionId));
        const { RunStore: RunStoreClass } = await import('./observability/run-store.js');
        runStore = RunStoreClass.getInstance();
        const { auditLogger } = await import('./security/audit-logger.js');
        const auditDir = process.env.CODEBUDDY_AUDIT_DIR || getCodeBuddyProfilePath();
        auditLogger.init({ logDir: auditDir, sessionId });
        runId = runStore.startRun('headless prompt', {
          channel: 'terminal',
          sessionId,
          ...(current?.workingDirectory ? { cwd: current.workingDirectory } : {}),
          tags: ['headless', modelToUse || 'unknown'],
        });
        agent.setRunId(runId);
        if (process.env.CODEBUDDY_LEARNING_FINALIZE === 'true') {
          const journal = runStore;
          const activeId = runId;
          getShutdownManager().registerHandler({
            name: 'headless-run', priority: 110,
            handler: () => journal.finalizeRun(activeId, 'cancelled'),
          });
        }
      }
    }

    await agent.systemPromptReady;
    // When MCP is opted in for this headless run, wait for the servers to finish
    // connecting so their tools (e.g. the Code Explorer / code-explorer bridge) are
    // registered before the first turn — otherwise the one-shot turn races init
    // and the agent never sees the MCP tools.
    if (process.env.CODEBUDDY_DISABLE_MCP !== 'true') {
      try {
        await agent.getMCPReady();
      } catch (e) {
        logger.debug('MCP readiness wait failed (continuing without MCP tools)', { error: String(e) });
      }
    }
    if (customAgentConfig?.systemPrompt) {
      agent.setSystemPrompt(customAgentConfig.systemPrompt);
    }
    if (customAgentConfig) {
      await applyCustomAgentToolFilter(customAgentConfig);
    }

    // Configure self-healing
    if (!selfHealEnabled) {
      agent.setSelfHealing(false);
    }

    // Configure confirmation service for headless mode (file grants remain scoped to the workspace)
    const { ConfirmationService } = await import("./utils/confirmation-service.js");
    const confirmationService = ConfirmationService.getInstance();
    confirmationService.setSessionFlag("allOperations", true);

    // Initialize interaction logger for headless session tracking
    try {
      const { getInteractionLogger } = await import('./logging/interaction-logger.js');
      const il = getInteractionLogger();
      il.startSession({
        model: modelToUse || 'unknown',
        provider: await getSessionLoggingProvider(agent.getClient()),
        cwd: process.cwd(),
        tags: ['headless'],
      });
      interactionLogger = il;
    } catch (e) { logger.debug('Failed to initialize headless interaction logger', { error: String(e) }); }

    // Slash commands must not be sent to the LLM as a user message.
    if (prompt.trim().startsWith('/')) {
      const { dispatchSlashPrompt } = await import('./commands/headless-slash.js');
      const handler = (await import('./commands/enhanced-command-handler.js')).getEnhancedCommandHandler();
      handler.setCodeBuddyClient(agent.getClient());
      const slash = await dispatchSlashPrompt(prompt.trim(), { client: agent.getClient() });
      // A handled command that asks to pass a prompt to the model (e.g.
      // /pipeline) continues into the agent turn, as the TUI dispatcher does.
      const forwardToAI = Boolean(slash?.passToAI && slash.prompt && !slash.failed && !slash.denied);
      if (slash?.handled && !forwardToAI) {
        const resultText = slash.output ?? slash.reason ?? '(slash command produced no output)';
        const format = outputFormat.toLowerCase();
        if (format === 'text' || format === 'markdown') {
          cli.stdout(resultText);
        } else {
          const slashEffectiveModel = modelToUse || process.env.GROK_MODEL || 'unknown';
          const slashCostExtended = agent.getSessionCostExtended?.() ?? { total: agent.getSessionCost(), estimated: true, pricing: 'unknown' as const, billing: 'pay-per-use' as const, inputTokens: 0, outputTokens: 0 };
          const slashOutputData: Record<string, unknown> = {
            result: resultText,
            cost: toHeadlessCost(slashCostExtended),
            model: slashEffectiveModel,
            messages: [{ role: 'assistant', content: resultText }],
          };
          // For slash commands, we don't have effective vs requested model tracking
          // since the agent hasn't processed a user message yet
          cli.stdout(JSON.stringify(slashOutputData));
        }
        // Persist the same outcome that the caller receives.
        runStatus = slash.failed || slash.denied ? 'failed' : 'completed';
        return runStatus === 'completed' ? 0 : 1;
      }
      if (forwardToAI && slash?.prompt) {
        prompt = slash.prompt;
      }
    }

    // Keep the historical stream unchanged unless the progressive contract is
    // explicitly enabled. The ordinary collector still owns session and result
    // handling; its observer only writes the events produced by the same loop.
    if (process.env.CODEBUDDY_HEADLESS_LIVE_EVENTS === 'true'
      && ['stream-json', 'streaming'].includes(outputFormat.toLowerCase())) {
      liveEvents = new (await import('./cli/headless-live-events.js')).HeadlessLiveEvents(process.stdout);
      await liveEvents.start(sessionStore.getCurrentSessionId() ?? '', agent.getCurrentModel());
    }
    const writer = liveEvents;
    const chatEntries = await agent.processUserMessage(prompt, writer
      ? { surface: 'cli', onEvent: event => writer.observe(event) }
      : { surface: 'cli' });
    if (!sessionStore.isEphemeral()) {
      await agent.saveCurrentSession();
    }
    if (writer?.outputError) throw writer.outputError;

    // WS3-T1 — session-end flush (handoff + lesson candidates). Awaited with
    // a hard cap so headless runs keep their continuity write without ever
    // hanging the exit; trivial sessions no-op inside the module.
    try {
      const { isConversationOnlyMemory } = await import('./agent/execution/artifact-completion.js');
      const { isHeadlessProjectStateSuspended } = await import('./utils/headless-project-state.js');
      if (!isConversationOnlyMemory(prompt) && !isHeadlessProjectStateSuspended()) {
        const { runSessionEndFlush, proposeSessionSkillAtEnd } = await import('./agent/session-end-flush.js');
        const skillNotice = proposeSessionSkillAtEnd(agent.getChatHistory());
        if (skillNotice) process.stderr.write(`\n${skillNotice}\n`);
        const flushTimeoutMs = parseInt(process.env.CODEBUDDY_SESSION_END_FLUSH_TIMEOUT_MS || '15000', 10);
        await Promise.race([
          runSessionEndFlush({ chatHistory: chatEntries, client: agent.getClient(), workDir: projectDir, sessionId: resumeStore.getCurrentSessionId() ?? undefined, startedAt }),
          new Promise<void>((resolve) => setTimeout(resolve, flushTimeoutMs).unref()),
        ]);
      }
    } catch (e) {
      logger.debug('Headless session-end flush skipped', { error: String(e) });
    }

    // Log entries to interaction logger
    if (interactionLogger) {
      for (const entry of chatEntries) {
        if (entry.type === 'user' || entry.type === 'assistant') {
          interactionLogger.logMessage({ role: entry.type, content: entry.content });
        } else if (entry.type === 'tool_result' && entry.toolCall) {
          interactionLogger.logMessage({ role: 'tool', content: entry.content });
        }
      }
      interactionLogger.endSession();
    }

    // Convert chat entries to OpenAI compatible message objects
    const messages: ChatCompletionMessageParam[] = [];

    for (const entry of chatEntries) {
      switch (entry.type) {
        case "user":
          messages.push({
            role: "user",
            content: entry.content,
          });
          break;

        case "assistant":
          const assistantMessage: ChatCompletionMessageParam = {
            role: "assistant",
            content: entry.content,
          };

          // Add tool calls if present
          if (entry.toolCalls && entry.toolCalls.length > 0) {
            assistantMessage.tool_calls = entry.toolCalls.map((toolCall) => ({
              id: toolCall.id,
              type: "function",
              function: {
                name: toolCall.function.name,
                arguments: toolCall.function.arguments,
              },
            }));
          }

          messages.push(assistantMessage);
          break;

        case "tool_result":
          if (entry.toolCall) {
            messages.push({
              role: "tool",
              tool_call_id: entry.toolCall.id,
              content: entry.content,
            });
          }
          break;
      }
    }

    // Extract the final assistant response directly from chatEntries. This is
    // the text used by every headless output mode and by the file flags.
    const lastAssistantEntry = [...chatEntries]
      .reverse()
      .find((entry) => entry.type === 'assistant');
    let resultText = lastAssistantEntry?.content ?? '';
    const refusalSuffix = lastAssistantEntry?.toolRefusalSuffix;
    if (outputSchemaPath && refusalSuffix && resultText.endsWith(refusalSuffix)) {
      resultText = resultText.slice(0, -refusalSuffix.length);
      process.stderr.write(`${refusalSuffix.trim()}\n`);
    }

    const client = agent.getClient();
    const effectiveModel = client.getLastEffectiveModel() ?? modelToUse ?? process.env.GROK_MODEL ?? 'unknown';
    if (isHeadlessFinalResponseEmpty(resultText)) {
      const { detectProviderFromEnv } = await import('./utils/provider-detector.js');
      const providerLabel = process.env.CODEBUDDY_PROVIDER?.trim()
        || detectProviderFromEnv()?.provider
        || 'unknown';
      process.stderr.write(`${formatEmptyHeadlessResponseError({
        provider: providerLabel,
        model: effectiveModel,
        durationMs: Date.now() - startedAt,
      })}\n`);
      runStatus = 'failed';
      return 1;
    }

    // Validate before writing or emitting any successful output. The schema
    // applies to the JSON value represented by the final assistant text, not
    // to the internal/OpenAI-compatible message history.
    if (outputSchemaPath && !lastAssistantEntry?.turnError) {
      const validation = validateOutputText(resultText, outputSchemaPath);
      if (!validation.valid) {
        cli.error('Output schema validation failed:');
        for (const error of validation.errors) {
          cli.error(`  - ${error}`);
        }
        return 1;
      }
    }

    if (outputLastMessagePath) {
      await writeFileAtomic(outputLastMessagePath, resultText);
    }

    const { getBuiltinToolNames } = await import('./codebuddy/tools.js');
    const knownToolNames = getBuiltinToolNames();
    const executedToolNames = chatEntries
      .filter((entry) => entry.type === 'tool_result' && entry.toolCall)
      .map((entry) => entry.toolCall?.function.name)
      .filter((toolName): toolName is string => Boolean(toolName));
    const proseToolCall = findUnexecutedProseToolCall(
      resultText,
      knownToolNames,
      executedToolNames,
    );
    if (proseToolCall) {
      cli.warn(`le modèle a décrit un appel d’outil sans l’exécuter : ${proseToolCall.toolName}`);
    }
    const exitCode = lastAssistantEntry?.turnError ? 1 : resolveHeadlessTurnExitCode(
      resultText,
      knownToolNames,
      executedToolNames,
    );
    runStatus = exitCode === 0 ? 'completed' : 'failed';

    // Gather cost and model info from the agent
    const sessionCostExtended = agent.getSessionCostExtended?.() ?? { total: agent.getSessionCost(), estimated: true, pricing: 'unknown' as const, billing: 'pay-per-use' as const, inputTokens: 0, outputTokens: 0 };
    const sessionCost = sessionCostExtended.total;
    const requestedModel = client.getLastRequestedModel();

    // MODELLABEL1: Warn on stderr when requested model differs from effective model in headless mode
    if (requestedModel && requestedModel !== effectiveModel) {
      const fallbackWarning = `⚠️  Modèle "${requestedModel}" non disponible, repli sur "${effectiveModel}"`;
      // Only warn once per process in headless mode
      if (!process.env.CODEBUDDY_MODEL_FALLBACK_WARNED) {
        process.env.CODEBUDDY_MODEL_FALLBACK_WARNED = 'true';
        process.stderr.write(fallbackWarning + '\n');
      }
    }

    // Output in the requested format
    const format = outputFormat.toLowerCase();
    if (format === 'text' || format === 'markdown') {
      // Text/markdown: only output the final assistant response.
      // MUST go to stdout so users can pipe it: `buddy "question" | jq`.
      if (resultText) {
        cli.stdout(resultText);
      }
    } else if (format === 'stream-json' || format === 'streaming') {
      // Stream JSON: each message on its own line (NDJSON)
      if (!liveEvents) {
        for (const message of messages) {
          process.stdout.write(JSON.stringify(message) + '\n');
        }
      }
      // Emit a final summary event
      const summaryData: Record<string, unknown> = {
        type: 'summary',
        result: resultText,
        cost: toHeadlessCost({ ...sessionCostExtended, total: sessionCost }),
        model: effectiveModel,
      };
      if (requestedModel && requestedModel !== effectiveModel) {
        summaryData.requestedModel = requestedModel;
      }
      if (liveEvents) await liveEvents.summary(summaryData);
      else process.stdout.write(JSON.stringify(summaryData) + '\n');
    } else {
      // Default: json — structured output goes to stdout (pipeable).
      const { autoWidget } = await import('./widgets/auto-widget.js');
      const widgetPayloads = chatEntries
        .filter((entry) => entry.type === 'tool_result')
        .map((entry) => entry.toolResult ?? { output: entry.content });
      const widget = await autoWidget(resultText, widgetPayloads);
      const { detectWidgetable } = await import('./widgets/widget-matcher.js');
      // `data` is a public structured-output field even when automatic HTML
      // rendering is disabled. The matcher is pure and does not open the
      // registry; typed payloads also bypass the table length gate.
      const candidate = widget.candidate ?? detectWidgetable(resultText, widgetPayloads);
      const outputData: Record<string, unknown> = {
        result: resultText,
        cost: toHeadlessCost({ ...sessionCostExtended, total: sessionCost }),
        model: effectiveModel,
        messages,
        ...(candidate ? { data: candidate.data } : {}),
        ...(widget.widgetHtml ? { widgetHtml: widget.widgetHtml } : {}),
      };
      if (requestedModel && requestedModel !== effectiveModel) {
        outputData.requestedModel = requestedModel;
      }
      cli.stdout(JSON.stringify(outputData));
    }
    return exitCode;
  } catch (error: unknown) {
    // Output error in appropriate format
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (liveEvents?.outputError) {
      // A broken stdout cannot carry its own diagnostic.
      runStatus = 'failed';
      cli.error(`Error: ${errorMessage}`);
      return 1;
    }
    const format = outputFormat.toLowerCase();
    if (format === 'text' || format === 'markdown') {
      cli.error(`Error: ${errorMessage}`);
    } else {
      // JSON error envelope also goes to stdout so piping stays consistent.
      cli.stdout(
        JSON.stringify({
          error: errorMessage,
          result: null,
          cost: { total: 0 },
          model: model || process.env.GROK_MODEL || 'unknown',
        })
      );
    }
    return 1;
  } finally {
    if (runStore && runId) {
      try {
        if (agent) {
          const ext = agent.getSessionCostExtended?.();
          if (ext) {
            runStore.updateMetrics(runId, {
              promptTokens: ext.inputTokens,
              completionTokens: ext.outputTokens,
              totalTokens: ext.inputTokens + ext.outputTokens,
              totalCost: ext.total,
            });
          }
        }
        if (process.env.CODEBUDDY_LEARNING_FINALIZE === 'true') {
          getShutdownManager().unregisterHandler('headless-run');
          await runStore.finalizeRun(runId, runStatus);
        } else {
          runStore.endRun(runId, runStatus);
        }
        runStore.dispose();
      } catch (e) { logger.debug('Headless run cleanup skipped', { error: String(e) }); }
    }
    if (interactionLogger) {
      try { interactionLogger.endSession(); } catch (e) { logger.debug('Failed to end headless interaction logger session', { error: String(e) }); }
    }
    if (agent) {
      try { agent.dispose({ skipSessionLearning: true }); } catch (e) { logger.debug('Headless agent cleanup skipped', { error: String(e) }); }
    }
    try {
      const { resetMCPClient } = await import('./mcp/mcp-client.js');
      await resetMCPClient();
    } catch (e) { logger.debug('Headless MCP cleanup skipped', { error: String(e) }); }
    if (previousDisableMCP === undefined) {
      delete process.env.CODEBUDDY_DISABLE_MCP;
    } else {
      process.env.CODEBUDDY_DISABLE_MCP = previousDisableMCP;
    }
    if (previousHeadless === undefined) {
      delete process.env.CODEBUDDY_HEADLESS;
    } else {
      process.env.CODEBUDDY_HEADLESS = previousHeadless;
    }
  }
}

program
  .name("buddy")
  // Git-style option scoping: ROOT options must come before the subcommand.
  // Without this, root flags are consumed from anywhere in argv and shadow
  // same-named subcommand options — e.g. `buddy lessons add -c RULE
  // --context ci` silently lost both to the root `-c, --context <patterns>`.
  .enablePositionalOptions()
  .description(
    "Terminal coding agent. No API key needed: start with `buddy login` (ChatGPT) or `buddy onboard` (local Ollama); `buddy doctor` says if you are ready."
  )
  .version(packageJson.version)
  .argument("[message...]", "Initial message to send to Code Buddy")
  .option("-d, --directory <dir>", "set working directory", process.cwd())
  .option('--grill-answers <file>', 'JSON replies for -p "/grill <idea>", including SHA-256 in final approval')
  .option('--grill-lang <language>', 'Interview language: fr | en', 'fr')
  .option("-k, --api-key <key>", "API key for a metered provider (optional; or set GROK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY)")
  .option("--save-settings", "persist the explicit API key and base URL for future launches")
  .option(
    "-u, --base-url <url>",
    "OpenAI-compatible base URL (optional; or set GROK_BASE_URL)"
  )
  .option(
    "-m, --model <model>",
    "model id (optional; defaults to the configured provider model)"
  )
  .option(
    "-p, --prompt <prompt>",
    "process a single prompt and exit (headless mode, alias: --print)"
  )
  .option(
    "--print <prompt>",
    "alias for --prompt: process a single prompt and exit (headless mode)"
  )
  .option(
    "-b, --browser",
    "launch browser UI instead of terminal interface"
  )
  .option(
    "--max-tool-rounds <rounds>",
    "maximum number of tool execution rounds (default: 50) (400 in YOLO mode)"
  )
  .option(
    "-s, --security-mode <mode>",
    "legacy alias of --permission-mode: suggest=default, auto-edit|full-auto=acceptEdits (shell commands outside the sandbox still ask); --permission-mode wins",
    parseCliSecurityMode
  )
  .option(
    "--output-format <format>",
    "output format for headless mode: json, stream-json, text, markdown"
  )
  .option(
    "-o, --output-last-message <file>",
    "write the agent's final text response directly and atomically to a file"
  )
  .addOption(
    new Option(
      "--output <format>",
      "legacy alias for --output-format"
    ).hideHelp()
  )
  .option(
    "--init",
    "initialize .codebuddy directory with templates and exit"
  )
  .option(
    "--dry-run",
    "preview changes without applying them (simulation mode)"
  )
  .option(
    "-c, --context <patterns>",
    "load specific files into context using glob patterns (e.g., 'src/**/*.ts,!**/*.test.ts')"
  )
  .option(
    "--no-cache",
    "disable response caching"
  )
  .option(
    "--no-self-heal",
    "disable self-healing auto-correction"
  )
  .option(
    "--compact",
    "headless: smallest possible prompt and tool set (any provider, not just local runtimes)"
  )
  .option(
    "--force-tools",
    "enable tools/function calling for local models (LM Studio)"
  )
  .option(
    "--probe-tools",
    "auto-detect tool support by testing the model at startup"
  )
  .option(
    "--plain",
    "use plain text output (minimal formatting)"
  )
  .option(
    "--no-color",
    "disable colored output"
  )
  .option(
    "--no-emoji",
    "disable emoji in output"
  )
  .option(
    "--list-models",
    "list available models from the API endpoint and exit"
  )
  .option(
    "--continue",
    "continue from the most recent saved session"
  )
  .option(
    "--resume [sessionId]",
    "resume a specific session by ID (supports partial matching); without an ID, pick a recent session"
  )
  .option(
    "--search-sessions <query>",
    "search saved sessions by content"
  )
  .option(
    "--max-price <dollars>",
    "maximum cost in dollars before stopping",
    "10.0"
  )
  .option(
    "--auto-approve",
    "automatically approve all tool executions"
  )
  .option(
    "--system-prompt <id>",
    "system prompt to use: default, minimal, secure, code-reviewer, architect (or custom from ~/.codebuddy/prompts/)"
  )
  .option(
    "--list-prompts",
    "list available system prompts and exit"
  )
  .option(
    "--agent <name>",
    "use a custom agent configuration from ~/.codebuddy/agents/"
  )
  .option(
    "--list-agents",
    "list available custom agents and exit"
  )
  .option(
    "--enabled-tools <patterns>",
    "only enable tools matching patterns (comma-separated, supports glob: bash,*file*,search)"
  )
  .option(
    "--disabled-tools <patterns>",
    "disable tools matching patterns (comma-separated, supports glob: bash,web_*)"
  )
  .option(
    "--setup",
    "API-key setup wizard (for keyless setup use `buddy login` or `buddy onboard`)"
  )
  .option(
    "--vim",
    "enable Vim keybindings for input"
  )
  .option(
    "--permission-mode <mode>",
    "permission mode: default, plan, acceptEdits, dontAsk, bypassPermissions",
    parseCliPermissionMode,
  )
  .option(
    "--dangerously-skip-permissions",
    "bypass all permission checks (use in trusted containers without network access)"
  )
  .option(
    "--allowed-tools <patterns>",
    "only enable tools matching patterns"
  )
  .option(
    "--disallowed-tools <patterns>",
    "block tools matching patterns"
  )
  .option(
    "--mcp-debug",
    "enable MCP debugging output"
  )
  .option(
    "--allow-outside",
    "allow file operations outside the workspace directory (disables workspace isolation)"
  )
  .option(
    "--output-schema <file>",
    "path to a JSON Schema file to validate the final response shape against"
  )
  .option(
    "--add-dir <paths...>",
    "grant additional writable directories (repeatable)"
  )
  .option(
    "--no-alt-screen",
    "disable alternate screen buffer for Ink UI"
  )
  .option(
    "--ephemeral",
    "skip session persistence (do not save session to disk)"
  )
  .option(
    "--system-prompt-override <text>",
    "replace the entire system prompt with this text"
  )
  .option(
    "--system-prompt-file <path>",
    "replace the entire system prompt with contents of a file"
  )
  .option(
    "--append-system-prompt <text>",
    "append text to the default system prompt"
  )
  .option(
    "--append-system-prompt-file <path>",
    "append file contents to the default system prompt"
  )
  .option(
    "--fallback-model <model>",
    "auto-fallback model when default is overloaded"
  )
  .option(
    "--profile <name>",
    "apply a built-in or configured profile (core, all, or [profiles.<name>])"
  )
  .option(
    "--from-pr <pr>",
    "link session to a GitHub pull request (number or URL)"
  )
  .option(
    "--yolo",
    "enable YOLO mode (full autonomy with guardrails, $100 cost cap)"
  )
  .option(
    "--quiet",
    "suppress informational logs (only show errors and responses)"
  )
  .option(
    "--verbose",
    "enable verbose/debug output"
  )
  .option(
    "--speak",
    "enable automatic speech synthesis of agent responses using Text-to-Speech"
  )
  .option(
    "--tts-provider <provider>",
    "TTS provider (edge-tts, espeak, say, piper, audioreader)"
  )
  .option(
    "--channel <name>",
    "Start with a messaging channel (telegram, discord, slack, …)"
  )
  .addOption(
    new Option(
      "--headless",
      "process the positional message and exit; used when -p would otherwise swallow the next option",
    ).hideHelp(),
  )
  .action(async (message, options) => {
    setInteractiveLogging(Boolean(process.stdin.isTTY && process.stdout.isTTY)
      && !options.prompt && !options.print && !options.headless);
    let setupDurationMs = 0;
    const unknownCommand = getNonInteractiveUnknownCommand({
      positionalArgs: Array.isArray(message) ? message : undefined,
      hasExplicitPrompt: Boolean(options.prompt || options.print || options.headless),
      stdinIsTTY: process.stdin.isTTY,
      stdoutIsTTY: process.stdout.isTTY,
    });
    if (unknownCommand) {
      process.stderr.write(t('cli.unknown_command', { command: unknownCommand }) + '\n');
      const suggestion = suggestCommand(unknownCommand, program.commands.flatMap(command => [command.name(), ...command.aliases()]));
      if (suggestion) process.stderr.write(t('cli.command_suggestion', { command: suggestion }) + '\n');
      process.exitCode = 1;
      return;
    }

    // Apply --quiet / --verbose flags
    if (options.quiet) {
      process.env.LOG_LEVEL = 'error';
      process.env.CODEBUDDY_QUIET = 'true';
      logger.setLevel('error');
    }
    if (options.verbose) {
      process.env.VERBOSE = 'true';
      process.env.DEBUG = 'true';
      logger.setLevel('debug');
    }
    const grillPrompt = options.prompt || options.print;
    if (typeof grillPrompt === 'string' && /^\/grill(?:\s|$)/.test(grillPrompt.trim())) {
      const output: string[] = [];
      const json = options.outputFormat === 'json';
      let complete = false;
      let failure: string | undefined;
      try {
        const { runGrill } = await import('./grill/run.js');
        const answers = options.grillAnswers && resolvePath(options.grillAnswers);
        if (options.directory) process.chdir(options.directory);
        complete = await runGrill(grillPrompt.trim().replace(/^\/grill\s*/, ''), {
          answers, lang: options.grillLang, access: await launchAccess(options),
        }, { output: value => { if (json) output.push(value); else cli.stdout(value); } });
        if (!complete) process.exitCode = 1;
      } catch (error) {
        const { redactGrillProse } = await import('./grill/redaction.js');
        failure = redactGrillProse(error instanceof Error ? error.message : String(error));
        cli.error(failure);
        process.exitCode = 1;
      } finally {
        if (json) cli.stdout(JSON.stringify({ result: output.join('\n\n'), approved: complete, ...(failure ? { error: failure } : {}) }));
      }
      return;
    }
    if (options.channel) {
      const { handleChannels } = await import('./commands/handlers/channel-handlers.js');
      await handleChannels('start', { type: String(options.channel) });
      return;
    }
    // Apply --speak / --tts-provider flags
    if (options.speak || options.ttsProvider) {
      const { getTTSManager } = await import('./input/text-to-speech.js');
      const ttsManager = getTTSManager();
      if (options.speak) {
        ttsManager.enable();
        ttsManager.setAutoSpeak(true);
      }
      if (options.ttsProvider) {
        const validProviders = ['edge-tts', 'espeak', 'say', 'piper', 'audioreader'] as const;
        if (validProviders.includes(options.ttsProvider as (typeof validProviders)[number])) {
          ttsManager.updateConfig({ provider: options.ttsProvider as (typeof validProviders)[number] });
        } else {
          startupLogger.warn(`⚠️ Invalid tts-provider: ${options.ttsProvider}. Valid: ${validProviders.join(', ')}`);
        }
      }
    }
    // Handle --setup flag (interactive setup wizard)
    if (options.setup) {
      const { runSetup } = await import("./utils/interactive-setup.js");
      try {
        await runSetup();
      } catch (error) {
        cli.error(`Nothing was saved: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      process.exit(0);
    }

    // Handle --init flag
    if (options.init) {
      const { initCodeBuddyProject, formatInitResult } = await lazyImport.initProject();
      const result = await initCodeBuddyProject();
      cli.info(formatInitResult(result));
      process.exit(result.success ? 0 : 1);
    }

    // Handle --list-models flag
    if (options.listModels) {
      const { resolveModelAccess } = await import('./providers/model-access.js');
      const { launchConnection } = await import('./providers/launch-connection.js');
      const { isSameDestination } = await import('./providers/key-destination.js');
      const found = await getDetectedProvider();
      const { baseURL = '' } = resolveModelAccess({ ...launchConnection(), found });
      const detected = isSameDestination(found?.baseURL, baseURL) ? found : null;
      try {
        const { resolveCliModelList } = await import('./cli/model-listing.js');
        const { models } = await resolveCliModelList({
          baseURL,
          provider: detected?.provider,
          defaultModel: detected?.defaultModel || process.env.CHATGPT_MODEL,
        });

        // Pipeable listing: stdout so `buddy --list-models | grep ...` works.
        cli.stdout("📋 Available models:\n");
        if (models.length > 0) {
          models.forEach((model: { id: string; owned_by?: string }) => {
            cli.stdout(`  • ${model.id}`);
          });
          cli.stdout(`\n  Total: ${models.length} model(s)`);
        } else {
          cli.stdout("  (no models found)");
        }
        process.exit(0);
      } catch (error) {
        cli.error(`❌ Error fetching models from ${baseURL}/models:`);
        cli.error(`   ${error instanceof Error ? error.message : String(error)}`);
        cli.error("\n💡 Make sure the API server is running (LM Studio, Ollama, etc.)");
        process.exit(1);
      }
    }

    // Handle --list-prompts flag
    if (options.listPrompts) {
      const { getPromptManager } = await import("./prompts/prompt-manager.js");
      const promptManager = getPromptManager();
      const prompts = await promptManager.listPrompts();

      // Pipeable listing (see --list-models).
      cli.stdout("📋 Available system prompts:\n");
      cli.stdout("  Built-in:");
      prompts.filter(p => p.source === 'builtin').forEach(p => {
        cli.stdout(`    • ${p.id}`);
      });

      const userPrompts = prompts.filter(p => p.source === 'user');
      if (userPrompts.length > 0) {
        cli.stdout("\n  User (~/.codebuddy/prompts/):");
        userPrompts.forEach(p => {
          cli.stdout(`    • ${p.id}`);
        });
      }

      cli.stdout("\n💡 Usage: buddy --system-prompt <id>");
      cli.stdout("   Create custom prompts in ~/.codebuddy/prompts/<name>.md");
      process.exit(0);
    }

    // Handle --list-agents flag
    if (options.listAgents) {
      const { getCustomAgentLoader } = await import("./agent/custom/custom-agent-loader.js");
      const loader = getCustomAgentLoader();
      const agents = loader.listAgents();

      // Pipeable listing (see --list-models).
      cli.stdout("📋 Available agents:\n");

      if (agents.length === 0) {
        cli.stdout("  (no custom agents found)");
        cli.stdout("\n💡 Create agents in ~/.codebuddy/agents/");
        cli.stdout("   Example: ~/.codebuddy/agents/_example.toml");
      } else {
        agents.forEach(agent => {
          const tags = agent.tags?.length ? ` [${agent.tags.join(', ')}]` : '';
          cli.stdout(`  • ${agent.id}: ${agent.name}${tags}`);
          if (agent.description) {
            cli.stdout(`      ${agent.description}`);
          }
        });
        cli.stdout(`\n  Total: ${agents.length} agent(s)`);
      }

      cli.info("\n💡 Usage: buddy --agent <id>");
      process.exit(0);
    }

    // Handle --search-sessions flag
    if (options.searchSessions) {
      const { searchSessions } = await import("./cli/session-commands.js");
      await searchSessions(options.searchSessions);
      process.exit(0);
    }

    // Handle --continue flag (resume last session, like mistral-vibe)
    if (options.continue) {
      const { getSessionStore } = await import("./persistence/session-store.js");
      const sessionStore = getSessionStore();
      const lastSession = await sessionStore.getLastSession();

      if (!lastSession) {
        cli.error("❌ No sessions found. Start a new session first.");
        process.exit(1);
      }

      await sessionStore.resumeSession(lastSession.id);
      cli.info(`📂 Resuming session: ${lastSession.name} (${lastSession.id})`);
      cli.info(`   ${lastSession.messages.length} messages, last accessed: ${lastSession.lastAccessedAt.toLocaleString()}\n`);
    }

    // Handle --resume flag (resume specific session by ID, like mistral-vibe)
    if (options.resume === true) {
      // P6: `--resume` without an ID opens the recent-session picker.
      const { pickRecentSession } = await import("./cli/session-commands.js");
      const picked = await pickRecentSession(20);
      if (!picked) process.exit(process.exitCode ?? 1);
      options.resume = picked;
    }
    if (options.resume) {
      const { getSessionStore } = await import("./persistence/session-store.js");
      const sessionStore = getSessionStore();
      const { resolveSessionIdMatch, reportAmbiguousSessionId } = await import("./cli/session-commands.js");
      const match = resolveSessionIdMatch(await sessionStore.listSessions(), options.resume);
      if (match.kind === 'ambiguous') {
        reportAmbiguousSessionId(options.resume, match.matches);
        process.exit(1);
      }
      const session = match.kind === 'found' ? match.session : null;

      if (!session) {
        cli.error(`❌ Session not found: ${options.resume}`);
        cli.info("\n📋 Recent sessions:");
        const recent = await sessionStore.getRecentSessions(5);
        recent.forEach(s => {
          cli.info(`   ${s.id} - ${s.name} (${s.messages.length} messages)`);
        });
        process.exit(1);
      }

      await sessionStore.resumeSession(session.id);
      cli.info(`📂 Resuming session: ${session.name} (${session.id})`);
      cli.info(`   ${session.messages.length} messages, last accessed: ${session.lastAccessedAt.toLocaleString()}`);
      const { buildSessionRecap, formatSessionRecap } = await import("./cli/session-picker.js");
      cli.info(`${formatSessionRecap(buildSessionRecap(session)).join("\n")}\n`);
    }

    // Load environment before changing cwd so root .env values (API keys) remain available
    // even when --directory points to a workspace without its own .env file.
    await ensureEnvLoaded();

    if (options.directory) {
      try {
        process.chdir(options.directory);
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`error: cannot change directory to ${options.directory}: ${detail}\n`);
        process.exit(1);
      }
    }

    // Initialize workspace isolation
    const { initializeWorkspaceIsolation } = await import("./workspace/workspace-isolation.js");
    const _workspaceIsolation = initializeWorkspaceIsolation({
      allowOutside: options.allowOutside,
      directory: process.cwd(),
      additionalPaths: options.addDir,
    });

    if (options.allowOutside) {
      cli.error("Warning: Workspace isolation DISABLED - file access is unrestricted");
    }

    // Initialize observability (Sentry/OpenTelemetry)
    let traceHeadlessRun: typeof import('./observability/tracing.js').traceHeadlessRun | undefined;
    try {
      const { isTelemetryEnabled } = await import('./utils/telemetry-config.js');
      if (isTelemetryEnabled()) {
        const observability = await import("./observability/index.js");
        observability.initObservability({
          headless: Boolean(options.prompt || options.print || options.headless || !process.stdin.isTTY),
        });
        traceHeadlessRun = observability.traceHeadlessRun;
      }
    } catch (err) {
      logger.debug('Observability init skipped', { error: String(err) });
    }

    try {
      const access = await launchAccess(options);
      let apiKey = access.apiKey ?? '';
      let { baseURL, model } = access; // model: can be overridden by --agent
      if (access.refusal) {
        cli.error(access.refusal);
        process.exit(1);
      }
      const maxToolRounds = options.maxToolRounds
        ? parseInt(options.maxToolRounds, 10) || undefined
        : undefined;

      if (!apiKey) {
        const { xaiLoginNeedsReauth } = await import('./providers/xai-oauth.js');
        const { missingProviderGuidance } = await import('./cli/first-run.js');
        if (xaiLoginNeedsReauth()) {
          logger.error(missingProviderGuidance({ xaiLoginExpired: true }));
          process.exit(1);
        }
        // The shortest first-run path is a direct ChatGPT OAuth login. Keep the
        // full wizard available, but do not make a new user navigate provider,
        // model, and TTS choices before seeing the coding agent work.
        const interactive =
          Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY) &&
          !options.prompt && !options.print && !options.headless &&
          process.env.CI !== 'true' && process.env.GITHUB_ACTIONS !== 'true';

        const { recoverFirstRunWithChatGpt } = await import('./cli/first-run.js');
        const setupStarted = Date.now();
        const recoveredProvider = await recoverFirstRunWithChatGpt({
          interactive,
          probeLocal: async () => {
            const { detectOllama } = await import('./wizard/environment-detection.js');
            const local = await detectOllama();
            return local.available && Boolean(local.models?.length);
          },
          setupLocal: async () => {
            cli.stdout('Ollama is running. Choose an installed model to start chatting.');
            const { runOnboarding } = await import('./wizard/onboarding.js');
            await runOnboarding();
          },
          ask: async (question) => {
            const readline = await import('readline');
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            try {
              return await new Promise<string>((resolve) => rl.question(question, resolve));
            } finally {
              rl.close();
            }
          },
          login: async () => {
            const { loginChatGptWithBrowser } = await import('./commands/login-chatgpt.js');
            cli.stdout('\n🔐 ChatGPT login');
            const auth = await loginChatGptWithBrowser(cli);
            cli.stdout(`✅ Authenticated${auth.email ? ` as ${auth.email}` : ''}. Starting Code Buddy…`);
          },
          reloadProvider: async () => {
            // Bust provider detection so the OAuth file written moments ago is
            // immediately visible to this same process.
            cachedProvider = undefined;
            const next = await launchAccess(options);
            return next.apiKey && next.baseURL ? { apiKey: next.apiKey, baseURL: next.baseURL, model: next.model } : null;
          },
          onLoginError: (err) => {
            cli.error(err instanceof Error ? err.message : String(err));
          },
        });

        setupDurationMs += Date.now() - setupStarted;

        if (recoveredProvider) {
          apiKey = recoveredProvider.apiKey;
          baseURL = recoveredProvider.baseURL;
          model = recoveredProvider.model;
        }

        if (!recoveredProvider) {
          const { formatNoProviderGuidance } = await import('./cli/first-run.js');
          const { detectOllama } = await import('./wizard/environment-detection.js');
          const local = await detectOllama();
          cli.error(formatNoProviderGuidance(local.available && Boolean(local.models?.length)));
          process.exit(1);
        }
      }

      // Command-line connection overrides are transient unless explicitly persisted.
      if (options.saveSettings && (options.apiKey || options.baseUrl)) {
        await saveCommandLineSettings(options, access);
      }

      // Enable force-tools mode for local models
      if (options.forceTools) {
        process.env.GROK_FORCE_TOOLS = 'true';
        cli.info("🔧 Force tools: ENABLED (function calling for local models)");
      }

      // Handle auto-approve mode
      if (options.autoApprove) {
        const { ConfirmationService } = await import("./utils/confirmation-service.js");
        const confirmationService = ConfirmationService.getInstance();
        confirmationService.setSessionFlag("allOperations", true);
        cli.info("✅ Auto-approve: ENABLED (all tool executions will be approved)");
      }

      // Handle --dangerously-skip-permissions (natively)
      if (options.dangerouslySkipPermissions) {
        const { ConfirmationService } = await import("./utils/confirmation-service.js");
        const confirmationService = ConfirmationService.getInstance();
        confirmationService.setSessionFlag("allOperations", true);
        confirmationService.setSessionFlag("fileOperations", true);
        confirmationService.setSessionFlag("bashCommands", true);
        process.env.GROK_SKIP_PERMISSIONS = 'true';
        cli.error("⚠️  DANGEROUS: All permission checks BYPASSED");
        cli.error("   Only use this in trusted containers without network access!");
      }

      // Handle --add-dir: validate via realpath and grant additional writable directories to workspace + bash sandbox
      const { resolveAdditionalWritableRoots, setNativeSandboxAdditionalPaths } = await import('./security/native-sandbox.js');
      if (options.addDir?.length) {
        const validatedAddDirs = resolveAdditionalWritableRoots(process.cwd(), {}, options.addDir);
        if (!Array.isArray(validatedAddDirs)) {
          throw new Error(`Unsafe --add-dir root refused: ${validatedAddDirs.error}`);
        }
        setNativeSandboxAdditionalPaths(validatedAddDirs);
        const { getTrustFolderManager } = await import('./security/trust-folders.js');
        for (const dir of validatedAddDirs) {
          if (!getTrustFolderManager().trustSessionFolder(dir)) {
            throw new Error(`Unsafe --add-dir root refused: ${dir}`);
          }
        }
        try {
          const { getSandboxManager } = await import("./security/sandbox.js");
          const sandboxManager = getSandboxManager();
          for (const dir of validatedAddDirs) {
            sandboxManager.allowPath(dir);
          }
        } catch (_err) {
          // Sandbox manager may not be initialized; dirs already passed to workspace isolation and bash sandbox
        }
        cli.info(`Writable directories added: ${validatedAddDirs.join(', ')}`);
      } else {
        setNativeSandboxAdditionalPaths([]);
      }

      // Handle --ephemeral: skip session persistence
      if (options.ephemeral) {
        const { getSessionStore } = await import("./persistence/session-store.js");
        const sessionStore = getSessionStore();
        sessionStore.setEphemeral(true);
        cli.info("Ephemeral mode: ENABLED (session will not be saved)");
      }

      // Handle --allowed-tools / --disallowed-tools
      if (options.allowedTools || options.disallowedTools) {
        const { setToolFilter, createToolFilter, getToolFilter } = await import("./utils/tool-filter.js");
        const existing = getToolFilter();
        const newFilter = createToolFilter({
          enabledTools: options.allowedTools || (existing.enabledPatterns.length > 0 ? existing.enabledPatterns.join(',') : undefined),
          disabledTools: options.disallowedTools || (existing.disabledPatterns.length > 0 ? existing.disabledPatterns.join(',') : undefined),
        });
        setToolFilter(newFilter);
        if (options.allowedTools) {
          cli.info(`Allowed tools: ${options.allowedTools}`);
        }
        if (options.disallowedTools) {
          cli.info(`Disallowed tools: ${options.disallowedTools}`);
        }
      }

      // Handle --mcp-debug
      if (options.mcpDebug) {
        process.env.MCP_DEBUG = 'true';
        cli.info("🔍 MCP debug: ENABLED");
      }

      // Set max-price for cost limit only when the flag is
      // given: its Commander default ("10.0") used to overwrite a MAX_COST
      // budget set in the environment (and the $100 YOLO default).
      const { readCliFlagValue } = await import('./config/middleware-limits.js');
      const explicitMaxPrice = readCliFlagValue(process.argv, '--max-price');
      if (explicitMaxPrice !== undefined) {
        const maxPrice = parseFloat(explicitMaxPrice) || 10.0;
        process.env.MAX_COST = maxPrice.toString();
      }

      // Handle tool filtering (like mistral-vibe --enabled-tools)
      if (options.enabledTools || options.disabledTools) {
        const { setToolFilter, getToolFilter, createToolFilter, formatFilterResult, filterTools } = await import("./utils/tool-filter.js");
        const { getAllCodeBuddyTools } = await import("./codebuddy/tools.js");

        // Merge with the filter already set by --allowed-tools / --disallowed-tools:
        // a tool the operator banned must stay banned when --enabled-tools or
        // --disabled-tools is also given.
        const existing = getToolFilter();
        const requested = createToolFilter({
          enabledTools: options.enabledTools,
          disabledTools: options.disabledTools,
        });
        const filter = {
          enabledPatterns: requested.enabledPatterns.length > 0 ? requested.enabledPatterns : existing.enabledPatterns,
          disabledPatterns: [...new Set([...existing.disabledPatterns, ...requested.disabledPatterns])],
        };
        setToolFilter(filter);

        const allTools = await getAllCodeBuddyTools();
        const result = filterTools(allTools, filter);
        cli.info(formatFilterResult(result));
      }

      // Handle --yolo flag (equivalent to /yolo on, skip confirmation in non-interactive)
      if (options.yolo) {
        const { getAutonomyManager } = await import("./utils/autonomy-manager.js");
        const autonomyManager = getAutonomyManager();
        // This run only: a one-shot flag must not leave the directory armed.
        autonomyManager.enableYOLO(false, { persist: false });
        autonomyManager.updateYOLOConfig({
          maxAutoEdits: 50,
          maxAutoCommands: 100,
        });
        process.env.YOLO_MODE = 'true';
        cli.error("YOLO mode: ENABLED (full autonomy, $100 cost cap)");
      }

      // Handle vim mode
      if (options.vim) {
        process.env.GROK_VIM_MODE = 'true';
        cli.info("Vim mode: ENABLED");
      }

      // Merge --print alias into --prompt
      const promptArg = [options.prompt, options.print].find(
        (value): value is string => typeof value === 'string' && value.trim().length > 0,
      );
      const hasExplicitPrompt = Boolean(
        promptArg || options.headless || (Array.isArray(message) && message.length > 0),
      );

      // Check for piped input (like mistral-vibe: cat file.txt | grok)
      // Avoid blocking on stdin when an explicit prompt is already provided
      // (common in programmatic exec/spawn usage where stdin stays open).
      let pipedInput = '';
      if (!process.stdin.isTTY && !hasExplicitPrompt) {
        // Reading from stdin (pipe or redirect)
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) {
          chunks.push(chunk);
        }
        pipedInput = Buffer.concat(chunks).toString('utf-8').trim();
      }

      // Combine piped input with any CLI prompt or message args
      const combinedPrompt = [
        promptArg,
        message?.join(' '),
        pipedInput
      ].filter(Boolean).join('\n\n');

      // Configure dry-run mode BEFORE the headless branch returns: `-p` runs
      // tools too, and a dry run must not apply them.
      if (options.dryRun) {
        const { ConfirmationService } = await import("./utils/confirmation-service.js");
        const confirmationService = ConfirmationService.getInstance();
        confirmationService.setDryRunMode(true);
        cli.info("🔍 Dry-run mode: ENABLED (changes will be previewed, not applied)");
      }

      // Headless mode: process prompt and exit (if prompt, message, or piped input provided)
      if (combinedPrompt && (promptArg || pipedInput || options.headless)) {
        // `--compact` asks for the shortest possible prompt, whatever the
        // provider. The mode already existed but was only reachable against a
        // local runtime. Measured on a one-sentence question against a remote
        // provider: 5 991 input tokens by default, and still 4 660 after
        // replacing the entire system prompt and disabling every tool — the
        // agent surface is what costs, not the wording.
        if (options.compact) {
          // false / 0 / off already in the environment keep the last word.
          // Overwriting them made `--compact` turn the mode on against the
          // refusal this flag is documented to respect.
          const { applyHeadlessCompactRequest } = await import('./config/headless-local-prompt.js');
          applyHeadlessCompactRequest(process.env, true);
        }
        const { resolveHeadlessOutputFormat } = await import('./cli/headless-options.js');
        const runPrompt = () => processPromptHeadless(
          combinedPrompt,
          apiKey,
          baseURL,
          model,
          maxToolRounds,
          options.selfHeal !== false,
          resolveHeadlessOutputFormat(options),
          options.outputLastMessage,
          options.outputSchema,
          options.agent,
          Boolean(options.model?.trim()),
          {
            systemPromptId: options.systemPrompt,
            systemPromptOverride: options.systemPromptOverride,
            systemPromptFile: options.systemPromptFile,
            appendSystemPrompt: options.appendSystemPrompt,
            appendSystemPromptFile: options.appendSystemPromptFile,
          },
        );
        if (process.env.PERF_TIMING === 'true') logStartupMetrics(setupDurationMs);
        const headlessExitCode = await (traceHeadlessRun ? traceHeadlessRun(runPrompt) : runPrompt());
        await finalizeHeadlessRun(headlessExitCode);
        return;
      }

      // Without a terminal the interactive UI can neither read keys nor exit
      // (Ink: "Raw mode is not supported"): a CI job running
      // `buddy -p "$PROMPT"` with an empty variable hung forever.
      if (!process.stdin.isTTY) {
        if (process.env.PERF_TIMING === 'true') logStartupMetrics(setupDurationMs);
        process.stderr.write(combinedPrompt
          ? 'Interactive mode requires a terminal: use -p/--prompt for a non-interactive run.\n'
          : 'No prompt (-p/--prompt is empty, stdin is empty) and no terminal for interactive mode.\n');
        process.exitCode = 1;
        return;
      }

      // First useful interactive line before the heavy agent/UI graph.
      cli.info("🤖 Starting Code Buddy Conversational Assistant...\n");

      recordStartupPhase('ui-load-start');
      const [rendererModule, CodeBuddyAgent, React, inkModule, ChatInterface] = await Promise.all([
        lazyImport.renderers(),
        lazyImport.CodeBuddyAgent(),
        lazyImport.React(),
        lazyImport.ink(),
        lazyImport.ChatInterface(),
      ]);
      const { initializeRenderers, configureRenderContext } = rendererModule;
      const { render } = inkModule;
      initializeRenderers();
      configureRenderContext({
        plain: options.plain,
        noColor: options.color === false,
        noEmoji: options.emoji === false,
      });

      let systemPromptId = options.systemPrompt;  // New: external prompt support
      let customAgentConfig = null;

      // Handle --agent flag: load custom agent configuration
      if (options.agent) {
        const { getCustomAgentLoader } = await import("./agent/custom/custom-agent-loader.js");
        const loader = getCustomAgentLoader();
        const agentConfig = loader.getAgent(options.agent);

        if (!agentConfig) {
          cli.error(`❌ Agent not found: ${options.agent}`);
          const agents = loader.listAgents();
          if (agents.length > 0) {
            cli.info("\n📋 Available agents:");
            agents.forEach(a => cli.info(`   • ${a.id}`));
          }
          process.exit(1);
        }

        customAgentConfig = agentConfig;
        cli.info(`🤖 Using agent: ${agentConfig.name}`);
        const { setActiveCustomAgentRuntime } = await import('./agent/custom/custom-agent-runtime.js');
        setActiveCustomAgentRuntime(agentConfig);

        // Override model if specified in agent config
        if (agentConfig.model) {
          model = agentConfig.model;
        }
      }

      // Folder trust (audit 2026-10-21, finding 1): ask once, before the
      // agent loads the repository's hooks, MCP servers and policy widening.
      if (process.stdin.isTTY && process.stdout.isTTY) {
        const { askProjectTrust } = await import('./commands/project-trust-command.js');
        await askProjectTrust(process.cwd());
      }

      const { resolveCliSystemPrompt } = await import('./services/system-prompt-override.js');
      let cliSystemPrompt: import('./services/system-prompt-override.js').ResolvedCliSystemPrompt;
      try {
        cliSystemPrompt = resolveCliSystemPrompt(options);
      } catch (error) {
        logger.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }

      recordStartupPhase('agent-create-start');
      const agent = new CodeBuddyAgent(
        apiKey,
        baseURL,
        model,
        maxToolRounds,
        true,
        systemPromptId,
        undefined,
        cliSystemPrompt.append,
        cliSystemPrompt.replace,
        { explicitModel: Boolean(options.model?.trim()) && !customAgentConfig?.model, reportSubagentRecovery },
      );
      recordStartupPhase('agent-create-done');
      await applyActiveLlmFailover(agent);
      logger.info(`Selected model: ${agent.getCurrentModel()}`);

      // Apply custom agent system prompt if configured
      if (customAgentConfig?.systemPrompt) {
        await agent.systemPromptReady;
        agent.setSystemPrompt(customAgentConfig.systemPrompt);
      }

      // Apply custom-agent tool filters after CLI-level filters have
      // been parsed. Explicit CLI allowlists win; agent disabledTools
      // are added as a defensive blacklist.
      if (customAgentConfig) {
        const { hasCustomAgentToolFilter, buildCustomAgentToolFilter } = await import('./agent/custom/custom-agent-tool-filter.js');
        if (hasCustomAgentToolFilter(customAgentConfig)) {
          const { getToolFilter, setToolFilter } = await import('./utils/tool-filter.js');
          const { getBuiltinToolNames } = await import('./codebuddy/tools.js');
          const filter = buildCustomAgentToolFilter(
            customAgentConfig,
            getToolFilter(),
            getBuiltinToolNames(),
          );
          setToolFilter(filter);
          const disabled = filter.disabledPatterns.length
            ? filter.disabledPatterns.join(',')
            : 'none';
          const enabled = filter.enabledPatterns.length
            ? filter.enabledPatterns.join(',')
            : 'all';
          cli.info(`Agent tool filter: allowed=${enabled}; disabled=${disabled}`);
        }
      }

      // Enable auto-observation for computer-use agents
      if (customAgentConfig?.tags?.includes('computer-use')) {
        agent.enableAutoObservation();
      }

      // Probe for tool support if requested
      if (options.probeTools) {
        cli.info("🔍 Probing model for tool support...");
        const hasToolSupport = await agent.probeToolSupport();
        if (!hasToolSupport) {
          cli.info("ℹ️ Tool support: NOT DETECTED (switching to chat-only mode)");
          agent.switchToChatOnlyMode();
        }
      }

      // Load context files if specified and inject into agent
      if (options.context) {
        const { ContextLoader, getContextLoader } = await lazyImport.contextLoader();
        const { include, exclude } = ContextLoader.parsePatternString(options.context);
        const contextLoader = getContextLoader(process.cwd(), {
          patterns: include,
          excludePatterns: exclude,
          respectGitignore: true,
        });
        const files = await contextLoader.loadFiles();
        if (files.length > 0) {
          cli.info(contextLoader.getSummary(files));
          // Inject context into agent's message history as a system message
          const contextContent = contextLoader.formatForPrompt(files);
          agent.addSystemContext(contextContent);
        }
      }

      // Configure caching and performance
      recordStartupPhase('perf-init-start');
      if (options.cache === false) {
        cli.info("📦 Response cache: DISABLED");
        // Disable performance caching when cache is disabled
        const { getPerformanceManager } = await lazyImport.performance();
        getPerformanceManager({ enabled: false });
      } else {
        // Initialize performance optimizations (lazy loading, tool caching, request optimization)
        const { initializePerformanceManager } = await lazyImport.performance();
        await initializePerformanceManager();
      }
      recordStartupPhase('perf-init-done');

      // Configure self-healing
      if (options.selfHeal === false) {
        agent.setSelfHealing(false);
        cli.info("🔧 Self-healing: DISABLED");
      }

      recordStartupPhase('user-settings-start');
      await ensureUserSettingsDirectory();
      recordStartupPhase('user-settings-done');

      // ── Crash recovery: detect unclean shutdown and offer session resume ──
      let crashResumed = false;
      if (!options.resume && !options.continue) {
        try {
          const { checkCrashRecovery, clearRecoveryFiles } = await import('./errors/crash-recovery.js');
          const recovery = await checkCrashRecovery(process.cwd());
          if (recovery) {
            const age = Date.now() - new Date(recovery.timestamp).getTime();
            const mins = Math.round(age / 60000);
            cli.info('== Previous Session Crash Detected ==');
            cli.info(`   Time: ${new Date(recovery.timestamp).toLocaleString()} (${mins} min ago)`);
            if (recovery.crashReason) {
              cli.info(`   Reason: ${recovery.crashReason}`);
            }
            if (recovery.sessionId && recovery.sessionId !== 'unknown') {
              cli.info(`   Session: ${recovery.sessionId}`);
              // Attempt to auto-resume the crashed session
              try {
                const { getSessionStore } = await import('./persistence/session-store.js');
                const sessionStore = getSessionStore();
                const session = await sessionStore.getSessionByPartialId(recovery.sessionId);
                if (session) {
                  await sessionStore.resumeSession(session.id);
                  crashResumed = true;
                  cli.info(`   Resuming session: ${session.name} (${session.messages.length} messages)`);
                } else {
                  cli.info('   Session no longer available — starting fresh.');
                }
              } catch (err) {
                logger.debug('Failed to resume crashed session', { error: String(err) });
                cli.info('   Could not resume session — starting fresh.');
              }
            }
            if (recovery.lastUserMessage) {
              const preview = recovery.lastUserMessage.length > 80
                ? recovery.lastUserMessage.substring(0, 80) + '...'
                : recovery.lastUserMessage;
              cli.info(`   Last message: "${preview}"`);
            }
            cli.info('');
            // Clear the recovery marker so we don't show this again
            await clearRecoveryFiles();
          }
        } catch (err) {
          // Non-fatal — don't block startup if recovery check fails
          logger.debug('Crash recovery check failed', { error: String(err) });
        }
      }

      // Support variadic positional arguments for multi-word initial message
      const initialMessage = Array.isArray(message)
        ? message.join(" ")
        : message;

      // Log startup metrics before UI render
      recordStartupPhase('ui-render');
      logStartupMetrics(setupDurationMs);

      const totalStartupMs = Date.now() - STARTUP_TIME - setupDurationMs;
      if (totalStartupMs > 5000) {
        logger.warn(`Slow startup detected: ${totalStartupMs}ms. Run with PERF_TIMING=true for phase breakdown.`);
      } else {
        logger.debug(`Startup completed in ${totalStartupMs}ms`);
      }

      // Configure Ink render options
      const inkOptions: Record<string, unknown> = { exitOnCtrlC: true };
      if (options.altScreen === false) {
        // --no-alt-screen disables Ink's alternate screen buffer
        inkOptions.patchConsole = false;
      }

      // Opt the interactive session into the Hermes-style post-session background
      // self-learning review (still gated by CODEBUDDY_LEARNING_BACKGROUND_REVIEW).
      // Only the interactive TUI enables it, so cron/headless/sub-agent runs cannot
      // trigger a review (recursion + cost safety).
      agent.enableBackgroundReview();

      // Memory fact reconciliation (remember tool and /remember) must use the
      // provider this session runs on, never a provider auto-detected from env.
      const { setFactsMemorySessionClient } = await import('./memory/facts-memory.js');
      setFactsMemorySessionClient(agent.getClient());

      // A resumed session (--resume, --continue, crash recovery) must reach both the model
      // history and the chat view; resumeSession() alone only selects the store's current session.
      let initialHistory: ChatEntry[] | undefined;
      if (options.resume || options.continue || crashResumed) {
        const { getSessionStore } = await import('./persistence/session-store.js');
        const resumedStore = getSessionStore();
        const resumedId = resumedStore.getCurrentSessionId();
        const resumed = resumedId ? await resumedStore.loadSession(resumedId) : null;
        if (resumed) {
          agent.hydratePersistedSession(resumed);
          initialHistory = agent.getChatHistory();
        }
      }

      // Opt-in retention runs after --resume/--continue selected their session, so it is never pruned.
      const { applySessionRetention } = await import('./persistence/session-retention.js');
      await applySessionRetention(agent.getSessionStore());

      const { proposeSessionSkillAtEnd } = await import('./agent/session-end-flush.js');
      const proposeSkillOnExit = () => {
        const notice = proposeSessionSkillAtEnd(agent.getChatHistory());
        if (notice) process.stderr.write(`\n${notice}\n`);
      };
      process.once('exit', proposeSkillOnExit);
      const finalizeLearning = process.env.CODEBUDDY_LEARNING_FINALIZE === 'true';
      const startInteractiveRun = async () => {
        try {
          const { RunStore } = await import('./observability/run-store.js');
          const runStore = RunStore.getInstance();
          const { auditLogger } = await import('./security/audit-logger.js');
          const auditDir = process.env.CODEBUDDY_AUDIT_DIR || getCodeBuddyProfilePath();
          auditLogger.init({ logDir: auditDir });
          const runId = runStore.startRun('interactive session', {
            channel: 'terminal',
            tags: ['interactive', model || 'unknown'],
          });
          agent.setRunId(runId);
          const cleanupRun = (): void | Promise<void> => {
            try {
              if (agent) {
                const ext = agent.getSessionCostExtended?.();
                if (ext) {
                  runStore.updateMetrics(runId, {
                    promptTokens: ext.inputTokens,
                    completionTokens: ext.outputTokens,
                    totalTokens: ext.inputTokens + ext.outputTokens,
                    totalCost: ext.total,
                  });
                }
              }
              if (finalizeLearning) return runStore.finalizeRun(runId, 'closed');
              runStore.endRun(runId, 'completed');
            } catch (_err) { /* ignore */ }
          };
          if (finalizeLearning) {
            getShutdownManager().registerHandler({ name: 'interactive-run', priority: 110, handler: cleanupRun });
          } else {
            process.on('exit', cleanupRun);
          }
        } catch (err) {
          logger.debug('RunStore init skipped', { error: String(err) });
        }
      };
      // Register before Ink can unmount, including an immediate Ctrl+C.
      if (finalizeLearning && !agent.getSessionStore().isEphemeral()) await startInteractiveRun();
      const terminal = render(React.createElement(ChatInterface, { agent, initialMessage, initialHistory }), inkOptions);

      // Initialize plugin system in background (non-blocking)
      setImmediate(async () => {
        try {
          const { getPluginManager } = await lazyImport.pluginManager();
          const pluginManager = getPluginManager();
          await pluginManager.discover();
        } catch (error) {
          logger.warn('Failed to initialize plugin system:', { error: String(error) });
        }
      });

      // Initialize interaction logger + RunStore in background (non-blocking)
      setImmediate(async () => {
        try {
          const { getInteractionLogger } = await import('./logging/interaction-logger.js');
          const interactionLogger = getInteractionLogger();
          const currentModel = agent.getCurrentModel?.() || model || 'unknown';
          interactionLogger.startSession({
            model: currentModel,
            provider: await getSessionLoggingProvider(agent.getClient()),
            cwd: process.cwd(),
            tags: ['interactive'],
          });
          (agent as unknown as Record<string, unknown>).__interactionLogger = interactionLogger;
          // WS3-T1 — pre-load the flush module so the sync `exit` handler
          // can call it (ESM has no require; dynamic import is async).
          const sessionEndFlush = await import('./agent/session-end-flush.js');
          const cleanup = () => {
            try { interactionLogger.endSession(); } catch (e) { logger.debug('Failed to end interaction logger session', { error: String(e) }); }
            // `exit` handlers are sync-only: write at least the handoff
            // (no LLM) so an interrupted session still leaves a resume
            // point. The full async flush runs on SIGINT/SIGTERM below.
            try {
              sessionEndFlush.writeHandoffSync(agent.getChatHistory());
            } catch (_err) { /* handoff is best-effort on hard exit */ }
          };
          const flushSession = async () => {
            cleanup();
            try {
              await Promise.race([
                sessionEndFlush.runSessionEndFlush({ chatHistory: agent.getChatHistory(), client: agent.getClient() }),
                new Promise<void>((resolve) => setTimeout(resolve, 8000).unref()),
              ]);
            } catch (_err) { /* never block exit on the flush */ }
          };
          process.on('exit', cleanup);
          getShutdownManager().registerHandler({ name: 'interactive-session', priority: 100, handler: flushSession });
        } catch (err) {
          logger.warn('Failed to initialize interaction logger', { error: String(err) });
        }

        if (!finalizeLearning) await startInteractiveRun();
      });

      // Check for updates in background after UI renders
      setImmediate(async () => {
        try {
          const { getUpdateNotifier } = await import('./utils/update-notifier.js');
          await getUpdateNotifier().checkAndNotify();
        } catch (_err) {
          // Update check should never break the CLI
        }
      });

      // Start background preloading of common modules after UI renders
      setImmediate(async () => {
        try {
          const { initializeCLILazyLoader } = await lazyImport.lazyLoader();
          initializeCLILazyLoader();
        } catch (_err) {
          logger.debug('Failed to preload CLI lazy loader', { error: _err });
        }
      });
      // In raw mode Ctrl+C is consumed by Ink; no OS SIGINT reaches the
      // shutdown manager. Unmounting alone leaves the agent's timers alive.
      await terminal.waitUntilExit();
      await getShutdownManager().shutdown({ exitCode: 0, showProgress: false });
    } catch (error: unknown) {
      const errorObj = error instanceof Error ? error : new Error(String(error));
      logger.error("Error initializing Code Buddy:", errorObj);
      cli.error(`Could not start Code Buddy: ${errorObj.message}`);
      process.exit(1);
    }
  });

// Git subcommand
const gitCommand = program
  .command("git")
  .description("Git operations with AI assistance");

gitCommand
  .command("commit-and-push")
  .description("Generate AI commit message and push to remote")
  .option("-d, --directory <dir>", "set working directory", process.cwd())
  .option("-k, --api-key <key>", "API key for a metered provider (optional; or set GROK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY)")
  .option("--save-settings", "persist the explicit API key and base URL for future launches")
  .option(
    "-u, --base-url <url>",
    "OpenAI-compatible base URL (optional; or set GROK_BASE_URL)"
  )
  .option(
    "-m, --model <model>",
    "model id (optional; defaults to the configured provider model)"
  )
  .option(
    "--max-tool-rounds <rounds>",
    "maximum number of tool execution rounds (default: 50)"
  )
  .action(async (own) => {
    // The same options may be written before `git`.
    const { apiKey: globalKey, baseUrl: globalUrl, model: globalModel, saveSettings } = program.opts();
    const options = { apiKey: globalKey, baseUrl: globalUrl, model: globalModel, saveSettings, ...own };
    // Load environment before changing cwd so root .env values (API keys) remain available
    // even when --directory points to a workspace without its own .env file.
    await ensureEnvLoaded();

    if (options.directory) {
      try {
        process.chdir(options.directory);
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`error: cannot change directory to ${options.directory}: ${detail}\n`);
        process.exit(1);
      }
    }

    try {
      const access = await launchAccess(options);
      const { apiKey, baseURL, model } = access;
      if (access.refusal) {
        cli.error(access.refusal);
        process.exit(1);
      }
      const maxToolRounds = options.maxToolRounds
        ? parseInt(options.maxToolRounds, 10) || undefined
        : undefined;

      if (!apiKey) {
        const { xaiLoginNeedsReauth } = await import('./providers/xai-oauth.js');
        const { missingProviderGuidance } = await import('./cli/first-run.js');
        logger.error(missingProviderGuidance({ xaiLoginExpired: xaiLoginNeedsReauth() }));
        process.exit(1);
      }

      // Command-line connection overrides are transient unless explicitly persisted.
      if (options.saveSettings && (options.apiKey || options.baseUrl)) {
        await saveCommandLineSettings(options, access);
      }

      const { handleCommitAndPushHeadless } = await import('./cli/headless.js');
      await handleCommitAndPushHeadless({
        apiKey, baseURL, model, maxToolRounds,
        configureAgent: applyActiveLlmFailover,
        info: cli.info,
      });
    } catch (error: unknown) {
      const errorObj = error instanceof Error ? error : new Error(String(error));
      logger.error("Error during git commit-and-push:", errorObj);
      process.exit(1);
    }
  });

// Lazy command registration: create lightweight Commander stubs that defer
// importing heavy modules until the command is actually invoked.
// This avoids loading MCP, provider, pipeline, etc. at startup.

/**
 * Register a lazy subcommand tree. When any subcommand action fires, the
 * real module is imported and re-parsed to handle the invocation.
 *
 * For createXxxCommand()-style modules that return a Command with nested
 * subcommands, we register a thin wrapper that delegates to the real
 * command tree on first use.
 */
function addLazyCommand(
  parent: typeof program,
  name: string,
  description: string,
  loader: () => Promise<import('commander').Command>,
  prevalidateArgv?: (argv: readonly string[]) => void | Promise<void>,
): void {
  // Create a pass-through command that accepts arbitrary args
  const stub = parent
    .command(name)
    .description(description)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .helpOption(false);

  // Override the parse to delegate to the real command
  stub.action(async () => {
    try {
      await prevalidateArgv?.(process.argv);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`error: ${message}\n`);
      process.exit(1);
    }
    const realCommand = await loader();
    // Replace the stub with the real command and re-parse
    removeCommands(parent, name);
    attachUnknownOptionHint(realCommand, parent);
    parent.addCommand(realCommand);
    // Re-parse argv so the real command handles subcommands & options
    await parent.parseAsync(process.argv);
  });
}

addLazyCommand(
  program,
  'models',
  'List, show or refresh the model catalog',
  async () => {
    const { createModelsCommand } = await import('./commands/models-command.js');
    return createModelsCommand();
  },
);

addLazyCommand(
  program,
  'try',
  'Run an isolated coding-agent demo (ChatGPT OAuth, Ollama, or --use-api-key)',
  async () => {
    const { createTryCommand } = await import('./commands/try.js');
    return createTryCommand();
  },
);

addLazyCommand(
  program,
  'import',
  'Import project rules and MCP servers from Cursor, Cline, Copilot, or Claude Code',
  async () => {
    const { createImportCommand } = await import('./commands/import.js');
    return createImportCommand();
  },
);

addLazyCommand(
  program,
  'explain',
  'Explain an unfamiliar repository in one Markdown or self-contained HTML artifact',
  async () => {
    const { createExplainCommand } = await import('./commands/explain.js');
    return createExplainCommand();
  },
);

addLazyCommand(
  program,
  'changelog',
  'Generate grouped release notes from Conventional Commits',
  async () => {
    const { createChangelogCommand } = await import('./commands/changelog.js');
    return createChangelogCommand();
  },
);

addLazyCommand(
  program,
  'ws',
  'Manage and search the opt-in multi-repository workspace',
  async () => {
    const { createWsCommand } = await import('./commands/ws.js');
    return createWsCommand();
  },
);

addLazyCommand(
  program,
  'provider',
  'Manage AI providers (Claude, ChatGPT, Grok, Gemini)',
  async () => {
    const { createProviderCommand } = await import('./commands/provider.js');
    return createProviderCommand();
  },
);

addLazyCommand(
  program,
  'mcp',
  'Manage MCP servers or expose Code Buddy with `buddy mcp serve`',
  async () => {
    const { createMCPCommand } = await import('./commands/mcp.js');
    return createMCPCommand();
  },
);

if (process.env.CODEBUDDY_FLEET_HARNESS === 'true') {
  addLazyCommand(program, 'harness', 'Consulter les lots du harnais de flotte', async () => {
    const { createHarnessCommand } = await import('./commands/harness.js');
    return createHarnessCommand();
  });
}

addLazyCommand(
  program,
  'campaign',
  'Native editorial, book-promotion and PubCommander campaign workspace',
  async () => {
    const { createCampaignCommand } = await import('./commands/campaign.js');
    return createCampaignCommand();
  },
);

addLazyCommand(
  program,
  'influencer',
  'Influencer & book-trailer media pipeline (scripts/influencer)',
  async () => {
    const { createInfluencerCommand } = await import('./commands/influencer.js');
    return createInfluencerCommand();
  },
);

addLazyCommand(
  program,
  'maison',
  'Household rhythm, holidays, quiet modes and private meal safety',
  async () => {
    const { createMaisonCommand } = await import('./commands/maison.js');
    return createMaisonCommand();
  },
);

addLazyCommand(
  program,
  'pipeline',
  'Manage and run pipeline workflows',
  async () => {
    const { createPipelineCommand } = await import('./commands/pipeline.js');
    return createPipelineCommand();
  },
);

// Channels command - manage channel connections (Telegram, Discord, Slack, etc.)
program
  .command("channels")
  .description("Manage channel connections (Telegram, Discord, Slack, etc.)")
  .argument("[action]", "start|stop|status|list|pairing", "list")
  .option("--type <type>", "Channel type (telegram|discord|slack|whatsapp|signal|google-chat|teams|matrix|webchat)")
  .option("--instance <name>", "Named channel instance, or default for an unnamed entry")
  .option("--config <path>", "Channel config file path")
  .option("--json", "Output JSON for status")
  .action(async (action, options) => {
    const { handleChannels } = await import("./commands/handlers/channel-handlers.js");
    await handleChannels(action, options);
  });

// Server command - start the HTTP/WebSocket API server
program
  .command("server")
  .description("Start the Code Buddy HTTP/WebSocket API server")
  // No Commander default: it would always win over PORT (documented in
  // docs/deployment.md as "also settable via PORT").
  .option("--port <port>", "server port (default: PORT, else 3000)")
  .option("--host <host>", "server host (default: HOST, else 127.0.0.1 — pass 0.0.0.0 to expose on the network)")
  .option("--no-auth", "disable JWT authentication (loopback development only)")
  .action(async (options) => {
    let port: number;
    try {
      port = parseListenPort(resolveListenPortSource(options.port, process.env.PORT));
    } catch (error) {
      process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
      return;
    }
    const { startServer } = await import("./server/index.js");
    try {
      await startServer({
        port,
        // Loopback unless the operator asks otherwise (flag, then HOST).
        ...(options.host ? { host: String(options.host) } : {}),
        authEnabled: options.auth !== false,
      });
    } catch (error) {
      logger.error("Failed to start server", error instanceof Error ? error : new Error(String(error)));
      process.exit(1);
    }
  });

program
  .command("voice")
  .description("Push-to-talk voice commands — speak an instruction, the agent acts, the reply is spoken")
  .option(
    "--mode <mode>",
    "voice ACT posture: default (guarded workspace, default) | plan (read-only) | acceptEdits | dontAsk | bypassPermissions",
    "default",
  )
  .action(async (options) => {
    const allowed = ["default", "plan", "acceptEdits", "dontAsk", "bypassPermissions"] as const;
    if (!(allowed as readonly string[]).includes(options.mode)) {
      cli.stdout(
        `error: unknown --mode '${options.mode}'. Values: ${allowed.join(", ")}`,
      );
      process.exit(1);
    }
    const mode = options.mode as (typeof allowed)[number];
    if (mode === "dontAsk" || mode === "bypassPermissions") {
      cli.stdout(
        `⚠️  Posture '${mode}': voice can EDIT FILES / RUN COMMANDS from a possibly-misheard transcript. Ctrl-C to abort.`,
      );
    }
    try {
      const { runVoiceCommand } = await import("./cli/voice-command.js");
      await runVoiceCommand({
        permissionMode: mode as "default" | "plan" | "acceptEdits" | "dontAsk" | "bypassPermissions",
      });
    } catch (error) {
      logger.error("Voice command session failed", error instanceof Error ? error : new Error(String(error)));
      process.exit(1);
    }
  });

program
  .command("remind [action] [args...]")
  .description("Reminders — the robot reminds you (meds…) and you flag them done (add|list|agenda|done|rm)")
  .option("--at <time>", "time of day HH:MM (for `add`)")
  .option("--date <date>", "one-shot date YYYY-MM-DD — fires once then retires (not recurring)")
  .option("--days <csv>", "days of week 0=Sun..6=Sat, e.g. 1,3,5 (default: every day)")
  .option("--ahead <n>", "agenda: how many days ahead to list (default 7)")
  .option("--daily", "every day (default when --days omitted)")
  .option("--message <text>", "custom spoken/sent text")
  .action(async (action: string | undefined, args: string[] = [], options) => {
    const r = await import("./companion/reminders.js");
    const act = (action || "list").toLowerCase();
    try {
      if (act === "add") {
        const label = args.join(" ").trim();
        if (!label || !options.at) {
          cli.stdout('Usage: buddy remind add "<label>" --at HH:MM [--date YYYY-MM-DD] [--days 1,3,5]');
          process.exitCode = 1;
          return;
        }
        const weekdays = (options.days as string | undefined)?.split(',').map(day => day.trim());
        if (weekdays?.some(day => !/^[0-6]$/.test(day))) {
          throw new Error('--days expects comma-separated weekdays from 0 to 6');
        }
        if ((options.date !== undefined && (weekdays || options.daily)) || (weekdays && options.daily)) {
          throw new Error('Use only one of --date, --days or --daily');
        }
        if (options.date === '') throw new Error('--date expects YYYY-MM-DD');
        const days = weekdays && [...new Set(weekdays.map(Number))];
        const rem = await r.addReminder({
          label,
          time: options.at,
          ...(options.date ? { date: String(options.date) } : days && days.length ? { days } : {}),
          ...(options.message ? { message: options.message } : {}),
        });
        cli.stdout(
          `✅ Added ${rem.id}: "${rem.label}" at ${rem.time} ${rem.date ? `on ${rem.date} (one-shot)` : rem.days?.length ? `on ${rem.days.join(",")}` : "daily"}`,
        );
      } else if (act === "list") {
        const list = await r.listReminders();
        if (!list.length) {
          cli.stdout('No reminders yet. Add one: buddy remind add "médicaments" --at 09:00');
          return;
        }
        for (const x of list) {
          const cadence = x.date ? `${x.date} (once)` : x.days?.length ? `[${x.days.join(",")}]` : "daily";
          cli.stdout(
            `${x.enabled ? "•" : "◦"} ${x.id}  ${x.time}  ${cadence}  ${x.label}` +
              `${x.lastDoneAt ? `  (last done ${x.lastDoneAt.slice(0, 16).replace("T", " ")})` : ""}`,
          );
        }
      } else if (act === "agenda") {
        const ahead = Number(options.ahead ?? 7);
        const now = new Date();
        const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead + 1);
        if (options.ahead !== undefined && (!/^\d+$/.test(options.ahead) || !Number.isFinite(end.getTime()))) {
          throw new Error('--ahead expects a non-negative whole number within the calendar range');
        }
        const agenda = r.agendaFor(await r.listReminders(), now.getTime(), ahead);
        if (!agenda.length) {
          cli.stdout("Rien de prévu dans cette période.");
          return;
        }
        for (const e of agenda) {
          const when = new Date(e.at).toLocaleDateString("fr-FR", { weekday: "short", day: "2-digit", month: "2-digit" });
          cli.stdout(`${when}  ${e.time}  ${e.label}  ${e.recurring ? "[récurrent]" : "[ponctuel]"}`);
        }
      } else if (act === "done") {
        const id = args[0];
        if (!id) {
          cli.stdout("Usage: buddy remind done <id>");
          process.exitCode = 1;
          return;
        }
        const done = await r.markDone(id, "cli");
        cli.stdout(done ? `✅ Marked done: ${done.label}` : `Reminder not found: ${id}`);
        if (!done) process.exitCode = 1;
      } else if (act === "rm" || act === "remove") {
        const id = args[0];
        if (!id) {
          cli.stdout("Usage: buddy remind rm <id>");
          process.exitCode = 1;
          return;
        }
        const removed = await r.removeReminder(id);
        cli.stdout(removed ? `🗑️  Removed ${id}` : `Reminder not found: ${id}`);
        if (!removed) process.exitCode = 1;
      } else {
        cli.stdout("Usage: buddy remind add|list|agenda|done|rm");
        process.exitCode = 1;
      }
    } catch (e) {
      cli.stdout(`❌ ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    }
  });

program
  .command("rules [action] [args...]")
  .description("Administer sensory rules (event→action) — list|templates|enable|disable|rm|runs|validate|add")
  .option("--json <rule>", "rule JSON (for `add`)")
  .option("--from-file <path>", "read rule JSON from a file (for `add`)")
  .option("--template <name>", "install a bundled rule template (for `add`)")
  .option("--limit <n>", "max rows (for `runs`)", "20")
  .action(async (action: string | undefined, args: string[] = [], options) => {
    const r = await import("./sensory/sensory-rules-engine.js");
    const act = (action || "list").toLowerCase();
    try {
      if (act === "list") {
        const rules = await r.listSensoryRules();
        if (!rules.length) {
          cli.stdout("No sensory rules. Edit ~/.codebuddy/sensory-rules.json or: buddy rules add --json '…'");
          return;
        }
        for (const x of rules) {
          cli.stdout(
            `${x.enabled === false ? "◦" : "•"} ${x.id}  on:${x.match.kind}  → ${x.action.type}` +
              `${x.cooldownMs ? `  cd:${Math.round(x.cooldownMs / 1000)}s` : ""}${x.name ? `  (${x.name})` : ""}`,
          );
        }
      } else if (act === "enable" || act === "disable") {
        const id = args[0];
        if (!id) {
          cli.stdout(`Usage: buddy rules ${act} <id>`);
          process.exitCode = 1;
          return;
        }
        const ok = await r.toggleSensoryRule(id, act === "enable");
        cli.stdout(
          ok
            ? `${act === "enable" ? "✅ enabled" : "⏸️  disabled"} ${id} (live within ~2s on a running server — no restart)`
            : `Rule not found: ${id}`,
        );
        if (!ok) process.exitCode = 1;
      } else if (act === "rm" || act === "remove") {
        const id = args[0];
        if (!id) {
          cli.stdout("Usage: buddy rules rm <id>");
          process.exitCode = 1;
          return;
        }
        const removed = await r.removeSensoryRule(id);
        cli.stdout(removed ? `🗑️  Removed ${id}` : `Rule not found: ${id}`);
        if (!removed) process.exitCode = 1;
      } else if (act === "runs") {
        const runs = await r.readRuleRuns(parseInt(options.limit, 10) || 20);
        if (!runs.length) {
          cli.stdout("No rule fires logged yet.");
          return;
        }
        for (const run of runs) {
          cli.stdout(
            `${new Date(run.ts).toISOString().slice(0, 19).replace("T", " ")}  ${run.ok ? "ok  " : "FAIL"}  ` +
              `${run.rule}  ${run.action}${run.detail ? `  ${String(run.detail).slice(0, 60)}` : ""}`,
          );
        }
      } else if (act === "validate") {
        const rules = await r.listSensoryRules();
        let bad = 0;
        for (const x of rules) {
          const v = r.validateRule(x);
          if (!v.ok) {
            bad++;
            cli.stdout(`❌ ${x.id}: ${v.errors.join("; ")}`);
          }
        }
        cli.stdout(bad ? `${bad} invalid rule(s).` : `✅ ${rules.length} rule(s) valid.`);
      } else if (act === "templates") {
        const { listRuleTemplates } = await import("./sensory/rule-templates.js");
        const templates = listRuleTemplates();
        cli.stdout("Available rule templates (install with: buddy rules add --template <name>):");
        for (const t of templates) {
          cli.stdout(`• ${t.name}  — ${t.description}`);
        }
      } else if (act === "add" && options.template) {
        const { getRuleTemplate } = await import("./sensory/rule-templates.js");
        const tpl = getRuleTemplate(String(options.template));
        if (!tpl) {
          cli.stdout(`❌ unknown template '${options.template}'. See: buddy rules templates`);
          process.exitCode = 1;
          return;
        }
        const rule = tpl.build();
        const validation = r.validateRule(rule);
        if (!validation.ok) {
          cli.stdout(`❌ template '${tpl.name}' failed validation:\n  - ${validation.errors.join("\n  - ")}`);
          process.exitCode = 1;
          return;
        }
        const res = await r.upsertSensoryRule(rule);
        cli.stdout(
          res.ok
            ? `✅ Installed template '${tpl.name}' as rule ${rule.id} (disabled? ${rule.enabled === false ? "yes" : "no"})`
            : `❌ rejected:\n  - ${res.errors.join("\n  - ")}`,
        );
        if (!res.ok) process.exitCode = 1;
      } else if (act === "add") {
        let raw = options.json as string | undefined;
        if (!raw && options.fromFile) {
          raw = await (await import("node:fs/promises")).readFile(options.fromFile, "utf8");
        }
        if (!raw) {
          cli.stdout(
            'Usage: buddy rules add --json \'{"id":"x","match":{"kind":"person_entered"},"action":{"type":"alert","message":"hi"}}\'',
          );
          process.exitCode = 1;
          return;
        }
        let rule;
        try {
          rule = JSON.parse(raw);
        } catch (e) {
          cli.stdout(`❌ invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
          process.exitCode = 1;
          return;
        }
        const res = await r.upsertSensoryRule(rule);
        cli.stdout(res.ok ? `✅ Saved rule ${rule.id}` : `❌ rejected:\n  - ${res.errors.join("\n  - ")}`);
        if (!res.ok) process.exitCode = 1;
      } else {
        cli.stdout("Usage: buddy rules list|templates|enable|disable|rm|runs|validate|add [--template <name>]");
        process.exitCode = 1;
      }
    } catch (e) {
      cli.stdout(`❌ ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    }
  });

// Cowork (the Electron desktop GUI) and the terminal CLI share engines.node
// (>=22.23.4). Without this guard an end-of-life Node 18/20 user who reaches
// index.js directly gets a cryptic Electron/Vite crash mid-launch instead of a
// clear message — a classic first-run star-killer.
const COWORK_MIN_NODE_MAJOR = 22;
const COWORK_MIN_NODE_VERSION = "22.23.4";
function assertNodeForCowork(): void {
  const major = Number(process.versions.node.split(".")[0]);
  if (Number.isFinite(major) && major < COWORK_MIN_NODE_MAJOR) {
    cli.stdout(
      `❌ Cowork (the desktop GUI) requires Node.js >= ${COWORK_MIN_NODE_VERSION} — you're on v${process.versions.node}.`,
    );
    cli.stdout(
      `   The terminal CLI and Cowork share the same minimum (engines.node >=${COWORK_MIN_NODE_VERSION}).`,
    );
    cli.stdout(
      `   Upgrade Node (e.g. \`nvm install ${COWORK_MIN_NODE_VERSION} && nvm use ${COWORK_MIN_NODE_VERSION}\`) and retry. Linux build notes: cowork/DEV-LINUX.md`,
    );
    process.exit(1);
  }
}

// Desktop GUI commands
program
  .command("gui")
  .description("Launch the Code Buddy desktop GUI (Electron)")
  .option("--dev", "start with Vite dev server (hot reload)")
  .option("--detach", "run in background")
  .action(async (options) => {
    assertNodeForCowork();
    const { launchDesktop } = await import("./desktop/launcher.js");
    const code = await launchDesktop({
      dev: options.dev,
      detach: options.detach,
    });
    process.exit(code);
  });

program
  .command("desktop")
  .description("Alias for 'buddy gui'")
  .option("--dev", "start with Vite dev server")
  .option("--detach", "run in background")
  .action(async (options) => {
    assertNodeForCowork();
    const { launchDesktop } = await import("./desktop/launcher.js");
    const code = await launchDesktop({
      dev: options.dev,
      detach: options.detach,
    });
    process.exit(code);
  });

program
  .command("install-gui")
  .description("Install Electron and build the desktop GUI")
  .action(async () => {
    assertNodeForCowork();
    const { installGUI } = await import("./desktop/installer.js");
    await installGUI();
  });

/**
 * xAI / Grok subscription login (`buddy login xai`). Same function as
 * `/login xai` (`src/commands/login-xai.ts`). Two-step so it works when stdin
 * can't be pasted into: step 1 opens the browser, step 2 (`--code`) exchanges
 * the code. An interactive TTY can paste the code inline.
 */
async function loginXaiCli(codeArg?: string): Promise<void> {
  const { loginXai, XAI_LOGIN_FAILED } = await import("./commands/login-xai.js");
  try {
    await loginXai({
      stdout: (message) => cli.stdout(message),
      error: (message) => cli.error(message),
      // Probe the model the subscription will run (xai-oauth in
      // provider-models.json, GROK_MODEL first), not a historical id.
      probeModel: xaiOauthDefaultModel(),
      ...(codeArg ? { code: codeArg } : {}),
      ...(process.stdin.isTTY
        ? {
            readCode: async () => {
              const readline = await import("readline");
              const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
              const answer: string = await new Promise((resolve) =>
                rl.question("Paste the code here (or Ctrl-C to finish later): ", resolve)
              );
              rl.close();
              return answer;
            },
          }
        : {}),
    });
  } catch (err) {
    if ((err as { code?: string }).code !== XAI_LOGIN_FAILED) {
      cli.error(`❌ Login failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exit(1);
  }
}

// Phase d.23+ — Authentication commands.
// Run the OAuth flow directly from the CLI so users don't have to enter
// the interactive TUI just to log in. Mirrors the `/login` slash command
// that's available inside a session.
program
  .command("login [provider]")
  .description("Authenticate with a provider (chatgpt | xai — uses your subscription, no API key)")
  .option("--code <code>", "Complete an xAI login with the code shown in the browser")
  .option("--no-browser", "Do not start browser sign-in; prints setup guidance (use --code to finish a pending xAI login)")
  .action(async (provider: string | undefined, options: { code?: string; browser?: boolean }) => {
    const target = (provider ?? "chatgpt").toLowerCase();
    const { isXaiLoginProvider } = await import("./commands/login-xai.js");
    if (isXaiLoginProvider(target)) {
      if (options.browser === false && !options.code) {
        cli.error('--no-browser was set, so xAI login did not start. Run `buddy login xai` in a browser session, or use `buddy onboard` to configure an API key. Use `buddy login xai --code <code>` to finish a pending login.');
        process.exitCode = 1;
        return;
      }
      await loginXaiCli(options.code);
      return;
    }
    if (target !== "chatgpt" && target !== "codex" && target !== "openai") {
      cli.stdout(`Unknown provider: "${provider}". Supported: \`chatgpt\`, \`xai\`.`);
      cli.stdout("Other providers (Gemini, Anthropic) authenticate via API key env vars.");
      process.exit(1);
    }
    const { LOGIN_NO_BROWSER_FLAG_MESSAGE } = await import(
      "./commands/login-prerequisites.js"
    );
    if (options.browser === false) {
      cli.error(LOGIN_NO_BROWSER_FLAG_MESSAGE);
      process.exit(1);
    }
    const { getCodexAuthFilePath } = await import(
      "./providers/codex-oauth.js"
    );
    const { loginChatGptWithBrowser } = await import('./commands/login-chatgpt.js');
    cli.stdout("🔐 ChatGPT login");
    try {
      const auth = await loginChatGptWithBrowser(cli);
      cli.stdout("✅ Authenticated successfully");
      if (auth.email) cli.stdout(`   Account:    ${auth.email}`);
      if (auth.plan_type) cli.stdout(`   Plan:       ${auth.plan_type}`);
      if (auth.is_fedramp) cli.stdout(`   FedRAMP:    yes`);
      const {
        CHATGPT_OAUTH_DEFAULT_MODEL,
        CHATGPT_OAUTH_SAFE_FALLBACK_MODEL,
        discoverChatGptModels,
        selectChatGptOAuthModel,
      } = await import('./providers/chatgpt-models.js');
      const catalog = await discoverChatGptModels(auth);
      cli.stdout(
        `   Model:      ${selectChatGptOAuthModel(CHATGPT_OAUTH_DEFAULT_MODEL, catalog)}`,
      );
      if (!catalog) cli.stdout(`   Safe fallback: ${CHATGPT_OAUTH_SAFE_FALLBACK_MODEL}`);
      cli.stdout(`\nTokens stored at: ${getCodexAuthFilePath()}`);
      cli.stdout("Run `buddy --print \"hello\"` to test, or just `buddy` for a chat session.");
    } catch (err) {
      cli.error(`❌ Login failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

program
  .command("logout [provider]")
  .description("Clear stored credentials for a provider (chatgpt | xai)")
  .action(async (provider?: string) => {
    const target = (provider ?? "chatgpt").toLowerCase();
    const { isXaiLoginProvider } = await import("./commands/login-xai.js");
    if (isXaiLoginProvider(target)) {
      const { hasXaiCredentials, clearXaiCredentials, getXaiAuthFilePath } =
        await import("./providers/xai-oauth.js");
      if (!nodeFs.existsSync(getXaiAuthFilePath()) && !hasXaiCredentials()) {
        cli.stdout("No xAI credentials on disk — already logged out.");
        return;
      }
      clearXaiCredentials();
      cli.stdout(`✅ xAI credentials cleared (${getXaiAuthFilePath()})`);
      return;
    }
    if (target !== "chatgpt" && target !== "codex" && target !== "openai") {
      cli.stdout(`Unknown provider: "${provider}". Supported: \`chatgpt\`, \`xai\`.`);
      process.exit(1);
    }
    const { hasCodexCredentials, clearCodexCredentials, getCodexAuthFilePath } =
      await import("./providers/codex-oauth.js");
    if (!hasCodexCredentials()) {
      cli.stdout("No ChatGPT credentials on disk — already logged out.");
      return;
    }
    clearCodexCredentials();
    cli.stdout(`✅ ChatGPT credentials cleared (${getCodexAuthFilePath()})`);
  });

program
  .command("trust [dir]")
  .description("Trust a folder: load its .env and the settings, channels, hooks, MCP servers, permissions and tools of its .codebuddy")
  .option("--list", "List trusted folders")
  .option("--revoke", "Forget the trust decision for the folder")
  .action(async (dir: string | undefined, options: { list?: boolean; revoke?: boolean }) => {
    const { runTrustCommand } = await import("./commands/project-trust-command.js");
    process.exitCode = runTrustCommand(dir, options, (line) => cli.stdout(line));
  });

program
  .command("whoami")
  .description("Show current authentication status (email, plan, OAuth model)")
  .action(async () => {
    const { chatGptProfileLoginHint, formatWhoamiStatus, whoamiLinesAfterChatGptRefreshFailure } = await import(
      "./commands/whoami-status.js"
    );
    const {
      hasCodexCredentials,
      getChatGptAuth,
      getLastChatGptRefreshFailure,
      describeChatGptRefreshFailure,
    } = await import(
      "./providers/codex-oauth.js"
    );

    let providerHealth: string[] = [];
    try {
      const { formatProviderHealthLines } = await import("./providers/provider-health.js");
      providerHealth = formatProviderHealthLines();
    } catch (error) {
      logger.debug("Health file optional or unreadable", { error });
    }

    let local: { provider: string; model?: string; baseURL?: string } | null = null;
    try {
      const { getSettingsManager } = await import("./utils/settings-manager.js");
      const settings = getSettingsManager().readUserSettingsIfPresent();
      if (settings?.provider) {
        local = {
          provider: settings.provider,
          ...(settings.model || settings.defaultModel
            ? { model: settings.model || settings.defaultModel }
            : {}),
          ...(settings.baseURL ? { baseURL: settings.baseURL } : {}),
        };
      }
    } catch (_error) {
      /* profile unreadable — ChatGPT status still prints */
    }

    if (!hasCodexCredentials()) {
      for (const line of formatWhoamiStatus({ chatgpt: null, local, providerHealth })) {
        cli.stdout(line);
      }
      const hint = chatGptProfileLoginHint();
      if (hint) cli.stdout(hint);
      return;
    }
    try {
      const auth = await getChatGptAuth();
      if (!auth) {
        // Null also means a failed refresh: say which, never "unreadable" for it.
        const refreshFailure = getLastChatGptRefreshFailure();
        cli.stdout(refreshFailure
          ? `ChatGPT: token refresh failed. ${describeChatGptRefreshFailure(refreshFailure)}`
          : "ChatGPT: token unreadable. Run `buddy logout` then `buddy login`.");
        for (const line of whoamiLinesAfterChatGptRefreshFailure(
          formatWhoamiStatus({ chatgpt: null, local }),
        )) {
          cli.stdout(line);
        }
        return;
      }
      const {
        CHATGPT_OAUTH_DEFAULT_MODEL,
        CHATGPT_OAUTH_SAFE_FALLBACK_MODEL,
        discoverChatGptModels,
        selectChatGptOAuthModel,
      } = await import('./providers/chatgpt-models.js');
      const catalog = await discoverChatGptModels(auth);
      for (const line of formatWhoamiStatus({
        chatgpt: {
          email: auth.email,
          plan: auth.plan_type,
          model: selectChatGptOAuthModel(CHATGPT_OAUTH_DEFAULT_MODEL, catalog),
          fedramp: auth.is_fedramp,
          ...(catalog ? {} : { fallback: CHATGPT_OAUTH_SAFE_FALLBACK_MODEL }),
        },
        local,
        providerHealth,
      })) {
        cli.stdout(line);
      }
    } catch (err) {
      cli.error(`Error reading credentials: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

// Active-LLM registry — list the LLMs you're logged into + the failover order.
program
  .command("llm [action] [prompt...]")
  .description("List active LLMs, or run several together: llm ensemble|consensus|race <prompt>")
  .option("--order <policy>", "Ordering: resilience | free-first | manual")
  .action(async (action: string | undefined, promptParts: string[] = [], opts: { order?: string }) => {
    const primary = await getDetectedProvider();
    const { buildActiveLlmRegistry } = await import("./providers/active-llm-registry.js");
    const registry = await buildActiveLlmRegistry({
      primary: primary
        ? {
            provider: primary.provider,
            apiKey: primary.apiKey,
            baseURL: primary.baseURL,
            model: primary.defaultModel,
          }
        : undefined,
      policy: opts.order as "resilience" | "free-first" | "manual" | undefined,
    });

    if (registry.all.length === 0) {
      cli.stdout("No active LLMs detected. Run `buddy login`, set an API key, or start Ollama.");
      return;
    }

    // "Together" — run several active LLMs at once and aggregate the result.
    const strategyByAction: Record<string, "ensemble" | "consensus" | "fastest" | "all"> = {
      ensemble: "ensemble",
      consensus: "consensus",
      race: "fastest",
      together: "all",
    };
    const strategy = action ? strategyByAction[action.toLowerCase()] : undefined;
    if (strategy) {
      const promptText = promptParts.join(" ").trim();
      if (!promptText) {
        cli.error(`Usage: buddy llm ${action} "<prompt>"`);
        process.exit(1);
      }
      const models = registry.all.map((p) => ({
        id: p.provider,
        name: p.provider,
        provider: "codebuddy" as const,
        model: p.model,
        apiKey: p.apiKey,
        baseURL: p.baseURL,
        enabled: true,
        costPerToken: p.costInputUsdPerMtok / 1_000_000,
      }));
      cli.stdout(`Running ${action} across ${models.map((m) => m.id).join(", ")} …`);
      const { createParallelExecutor } = await import("./agent/parallel/parallel-executor.js");
      const executor = createParallelExecutor({ models, strategy });
      const result = await executor.execute(promptText);
      // Show each LLM's own answer — the point of running them together.
      for (const r of result.responses) {
        if (r.error) {
          cli.stdout(`\n── ${r.modelName} ❌ ${r.error.slice(0, 140)}`);
        } else {
          cli.stdout(`\n── ${r.modelName}  (${r.latency}ms, ${r.tokensUsed} tok)\n${r.content.trim()}`);
        }
      }
      cli.stdout(`\n${executor.formatResult(result)}`);
      return;
    }

    cli.stdout("Active LLMs (logged in + reachable):");
    for (const p of registry.all) {
      const isPrimary = registry.primaryProvider === p.provider ? "  ← primary" : "";
      const tag = p.isLocal ? "local" : "cloud";
      const cost = p.costInputUsdPerMtok === 0 ? "$0" : `$${p.costInputUsdPerMtok}/Mtok`;
      cli.stdout(`  • ${p.provider.padEnd(10)} [${tag}] ${p.model}  (${cost})${isPrimary}`);
    }
    if (registry.fallbacks.length > 0) {
      cli.stdout(
        `\nFailover order: ${primary?.provider ?? "?"} → ${registry.fallbacks
          .map((f) => f.provider)
          .join(" → ")}`,
      );
    } else {
      cli.stdout("\nNo additional active LLMs available for failover.");
    }
    const { getConfigManager } = await import("./config/toml-config.js");
    const { isDeclaredProviderFallbackEnabled } = await import(
      "./providers/provider-failover-policy.js"
    );
    const on =
      isDeclaredProviderFallbackEnabled() ||
      Boolean(getConfigManager().getConfig().llm?.enabled);
    cli.stdout(
      `Auto-failover: ${on ? "ON" : "OFF  (enable with CODEBUDDY_PROVIDER_FALLBACK=true; CODEBUDDY_LLM_FAILOVER is a deprecated alias)"}`,
    );
  });

// Council — capability-aware multi-LLM router + ensemble (judge + consensus) + learning.
program
  .command("council [task...]")
  .description("Ask a capability-routed AI council with conductor roles, judge + reconcile the answers, and learn winners per task type")
  .option("-n, --count <n>", "How many models to consult (default 3)")
  .option("--models <list>", "Restrict to these providers/models (comma list)")
  .option("--judge <model>", "Provider/model to use as the impartial judge")
  .option("--task-type <tag>", "Override inferred task type (code|reasoning|french|vision|general|literary categories)")
  .option("--task <tag>", "Task type for `council scoreboard best`")
  .option("--no-consensus", "Skip the consensus/agreement summary")
  .option("--scoreboard", "Print the learned model ranking and exit")
  .option("--fleet", "Also consult connected fleet peers (other machines' Code Buddy) over the network")
  .option("--no-conductor", "Disable adaptive council roles and ask every model the exact same prompt")
  .option("--no-synthesis", "Disable the final collective synthesis pass")
  .action(
    async (
      taskParts: string[] = [],
      options: { count?: string; models?: string; judge?: string; taskType?: string; task?: string; consensus?: boolean; scoreboard?: boolean; fleet?: boolean; conductor?: boolean; synthesis?: boolean },
    ) => {
      if (taskParts[0]?.toLowerCase() === 'scoreboard') {
        const { runScoreboardCommand } = await import("./commands/council-scoreboard.js");
        const ok = runScoreboardCommand(taskParts.slice(1), cli.stdout, undefined, { task: options.task });
        if (!ok) process.exitCode = 1;
        return;
      }
      const { runCouncil } = await import("./commands/council.js");
      await runCouncil(
        (taskParts || []).join(" ").trim(),
        {
          count: options.count ? Number(options.count) : undefined,
          models: options.models,
          judge: options.judge,
          taskType: options.taskType,
          consensus: options.consensus,
          scoreboard: options.scoreboard,
          fleet: options.fleet,
          conductor: options.conductor,
          synthesis: options.synthesis,
        },
        cli.stdout,
      );
    },
  );

// MCP Server command - run Code Buddy as an MCP tool provider over stdio
program
  .command("mcp-server")
  .description("Legacy alias for `buddy mcp serve`")
  .option("--list", "List available MCP tools and exit")
  .option("--allow-write", "Expose write, shell, and execution tools. In MCP, a tool that is not read-only runs only if it is on the explicit allowlist in src/mcp/mcp-write-allowlist.ts, with its destination keys confined to the workspace. Any other path-shaped string argument that resolves outside the workspace is refused. Other write tools, including computer_control, are refused by default. Shell runs in the workspace sandbox; if no sandbox is available, MCP refuses the unconfined escalation even when CODEBUDDY_AUTO_CONFIRM=true. Agent tools receive that same write context. desktop_screenshot confines output_path. memory_save and ckg_ingest are not on the allowlist; they write the profile and do not take a destination path. The interactive agent and headless mode are unchanged.")
  .option("--tools <glob>", "Restrict exposed tool names with glob patterns")
  .action(async (options) => {
    if (options.list) {
      const { CodeBuddyMCPServer } = await import("./mcp/mcp-server.js");
      const tools = CodeBuddyMCPServer.getToolDefinitions({
        ...(options.allowWrite ? { allowWrite: true } : {}),
        ...(options.tools ? { tools: options.tools } : {}),
      });
      // Pipeable listing.
      for (const tool of tools) {
        cli.stdout(`${tool.name}: ${tool.description}`);
      }
      return;
    }

    try {
      const { serveMCP } = await import("./commands/mcp.js");
      await serveMCP({
        ...(options.allowWrite ? { allowWrite: true } : {}),
        ...(options.tools ? { tools: options.tools } : {}),
      });
    } catch (error) {
      logger.error("Failed to start MCP server", error instanceof Error ? error : new Error(String(error)));
      process.exit(1);
    }
  });

// Register extracted CLI command modules lazily.
// Each registerXxxCommands function only imports `type { Command }` from commander
// and its action handlers already use dynamic imports, but loading the module
// file itself pulls in transitive dependencies (logger, etc.) at startup.
// By deferring the import until the command is matched, we avoid that cost.

addLazyCommandGroup(program, 'daemon', 'Manage the Code Buddy daemon (background process)', async () => {
  const { registerDaemonCommands } = await import('./commands/cli/daemon-commands.js');
  registerDaemonCommands(program);
});

addLazyCommandGroup(program, 'grill', 'Interview an idea before approving a plan', async () => {
  const { registerGrillCommand } = await import('./commands/cli/grill-command.js');
  registerGrillCommand(program, launchAccess);
});

addLazyCommandGroup(program, 'ruche', 'Signed coordination prototype (opt-in)', async () => {
  const { registerRucheCommand } = await import('./commands/cli/ruche-command.js');
  registerRucheCommand(program);
});

addLazyCommandGroup(program, 'trigger', 'Manage event triggers for automated agent responses', async () => {
  const { registerTriggerCommands } = await import('./commands/cli/daemon-commands.js');
  registerTriggerCommands(program);
});

addLazyCommandGroup(program, 'speak', 'Synthesize speech using AudioReader TTS', async () => {
  const { registerSpeakCommand } = await import('./commands/cli/speak-command.js');
  registerSpeakCommand(program);
});

addLazyCommandGroup(program, 'assistant', 'Manage the voice assistant (Lisa): improvement loop, voice', async () => {
  const { registerAssistantCommand } = await import('./commands/assistant.js');
  registerAssistantCommand(program);
});

addLazyCommandGroup(program, 'self', 'Inspect Code Buddy’s documented self-model and evolution', async () => {
  const { createSelfCommand } = await import('./commands/self.js');
  program.addCommand(createSelfCommand());
});

addLazyCommandGroup(program, 'widgets', 'Inline conversation widgets: list, preview, generate (authored)', async () => {
  const { registerWidgetsCommand } = await import('./commands/widgets.js');
  registerWidgetsCommand(program);
});

addLazyCommandGroup(program, 'security', 'Consolidated security audit of the local profile and project', async () => {
  const { registerSecurityCommand } = await import('./commands/cli/security-command.js');
  registerSecurityCommand(program);
});

// Utility commands (doctor, security-audit, onboard, webhook) are all registered
// by a single registerUtilityCommands() call, so we must remove all stubs before
// re-registering to avoid Commander duplicate command errors.
const utilityCommandNames = ['doctor', 'security-audit', 'onboard', 'webhook', 'ollama'];
const loadUtilityCommands = async () => {
  // Remove all utility stubs at once
  removeCommands(program, utilityCommandNames);
  const { registerUtilityCommands } = await import('./commands/cli/utility-commands.js');
  registerUtilityCommands(program);
  for (const name of utilityCommandNames) {
    const command = program.commands.find((candidate) => candidate.name() === name);
    if (command) attachUnknownOptionHint(command, program);
  }
  await program.parseAsync(process.argv);
};

for (const cmdName of utilityCommandNames) {
  const desc = cmdName === 'doctor' ? 'Diagnose Code Buddy environment, dependencies, and configuration'
    : cmdName === 'security-audit' ? 'Run a security audit of your Code Buddy environment'
    : cmdName === 'onboard' ? 'Interactive setup wizard for Code Buddy'
    : cmdName === 'ollama' ? 'Inspect or update the local Ollama runtime'
    : 'Manage webhook triggers';

  const stub = program
    .command(cmdName)
    .description(desc)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .helpOption(false);

  stub.action(async () => {
    await loadUtilityCommands();
  });
}

// Enterprise-grade commands
addLazyCommandGroup(program, 'heartbeat', 'Manage the heartbeat engine (periodic agent wake)', async () => {
  const { registerHeartbeatCommands } = await import('./commands/cli/native-engine-commands.js');
  registerHeartbeatCommands(program);
});

addLazyCommandGroup(program, 'hub', 'Skills marketplace (search, install, publish)', async () => {
  const { registerHubCommands } = await import('./commands/cli/native-engine-commands.js');
  registerHubCommands(program);
});

addLazyCommandGroup(program, 'curator', 'Propose-only maintenance report (memory, skills, CKG, lessons, costs)', async () => {
  const { registerCuratorCommand } = await import('./commands/curator-cli.js');
  registerCuratorCommand(program);
});

addLazyCommandGroup(program, 'triage', 'Write a local redacted support bundle and prompt (no network, launches nothing)', async () => {
  const { registerTriageCommand } = await import('./commands/cli/triage-command.js');
  registerTriageCommand(program);
});

addLazyCommandGroup(program, 'gateway-pairing', 'Operator approval for gateway device pairing', async () => {
  const { registerGatewayPairingCommands } = await import('./commands/cli/native-engine-commands.js');
  registerGatewayPairingCommands(program);
});

addLazyCommandGroup(program, 'screen', 'Capture, record, or watch the screen / a window (real-time machine context)', async () => {
  const { registerScreenCommands } = await import('./commands/cli/screen-commands.js');
  registerScreenCommands(program);
});

addLazyCommandGroup(
  program,
  'autonomy',
  'Autonomous fleet loop (claim + run colab tasks on local-first models)',
  async () => {
    const { registerFleetAutonomyCommands } = await import('./commands/cli/native-engine-commands.js');
    registerFleetAutonomyCommands(program);
  },
  ['colab'],
);

addLazyCommandGroup(program, 'device', 'Manage paired device nodes (SSH, ADB, local)', async () => {
  const { registerDeviceCommands } = await import('./commands/cli/device-commands.js');
  registerDeviceCommands(program);
});

addLazyCommandGroup(program, 'identity', 'Manage agent identity files (SOUL.md, USER.md, etc.)', async () => {
  const { registerIdentityCommands } = await import('./commands/cli/native-engine-commands.js');
  registerIdentityCommands(program);
});

addLazyCommandGroup(program, 'companion', 'Configure Buddy as a ChatGPT-backed voice companion', async () => {
  const { registerCompanionCommands } = await import('./commands/cli/native-engine-commands.js');
  registerCompanionCommands(program);
});

addLazyCommandGroup(program, 'groups', 'Manage group chat security', async () => {
  const { registerGroupCommands } = await import('./commands/cli/native-engine-commands.js');
  registerGroupCommands(program);
});

addLazyCommandGroup(program, 'auth-profile', 'Manage authentication profiles (API key rotation)', async () => {
  const { registerAuthProfileCommands } = await import('./commands/cli/native-engine-commands.js');
  registerAuthProfileCommands(program);
});

addLazyCommand(
  program,
  'token',
  'Mint a signed JWT for the API and the mobile PWA',
  async () => {
    const { createTokenCommand } = await import('./commands/token.js');
    return createTokenCommand();
  },
);

addLazyCommand(program, 'pair', 'Pair an Android authenticator with a local one-time code', async () => {
  const { createPairCommand } = await import('./commands/device-auth.js');
  return createPairCommand();
});

addLazyCommand(program, 'devices', 'Manage Android authentication devices', async () => {
  const { createDevicesCommand } = await import('./commands/device-auth.js');
  return createDevicesCommand();
});

addLazyCommandGroup(program, 'fleet', 'Inspect Fleet routing and dispatch policy decisions', async () => {
  const { registerFleetCommands } = await import('./commands/cli/fleet-commands.js');
  registerFleetCommands(program);
});

addLazyCommandGroup(program, 'code-explorer', 'Interact with CodeExplorer for code understanding and session syncing', async () => {
  const { registerCodeExplorerCommands } = await import('./commands/cli/code-explorer-commands.js');
  registerCodeExplorerCommands(program);
});

addLazyCommandGroup(program, 'hermes', 'Inspect the native Code Buddy agent profile', async () => {
  const { registerHermesCommands } = await import('./commands/cli/hermes-commands.js');
  registerHermesCommands(program);
});

addLazyCommandGroup(program, 'acp', 'Run Code Buddy as an ACP (Agent Client Protocol) agent over stdio for editor integration', async () => {
  const { registerAcpCommand } = await import('./commands/cli/acp-command.js');
  registerAcpCommand(program);
});

addLazyCommandGroup(program, 'tools', 'Inspect tool profiles and effective tool availability', async () => {
  const { registerToolsCommands } = await import('./commands/cli/tools-commands.js');
  registerToolsCommands(program);
});

// One `catalog` group: feature states and evidence (#245) plus the source-code
// catalogue, DGM coverage and article links (#239/#248). Two stubs with the same
// name would load only the first implementation.
addLazyCommandGroup(program, 'catalog', 'Inspect feature states, evidence and the source-code catalogue', async () => {
  const { registerCatalogCommands } = await import('./commands/cli/catalog-command.js');
  registerCatalogCommands(program);
});

addLazyCommandGroup(program, 'autonomous-code', 'Run a guarded Agentic Coding Cell task contract', async () => {
  const { registerAutonomousCodeCommand } = await import('./commands/cli/autonomous-code-command.js');
  registerAutonomousCodeCommand(program);
});

addLazyCommandGroup(program, 'session', 'Manage saved sessions', async () => {
  const { registerSessionCommands } = await import('./cli/session-commands.js');
  registerSessionCommands(program);
}, ['sessions']);

addLazyCommandGroup(program, 'config', 'Show environment variable configuration and validation', async () => {
  const { registerConfigCommand } = await import('./commands/cli/config-command.js');
  registerConfigCommand(program);
});

addLazyCommandGroup(program, 'policy', 'Per-domain policy findings and repair', async () => {
  const { registerPolicyCommand } = await import('./commands/cli/policy-command.js');
  registerPolicyCommand(program);
});

// Dev workflows — plan, run, pr, fix-ci, explain
addLazyCommandGroup(program, 'dev', 'Golden-path developer workflows (plan, run, pr, fix-ci, explain)', async () => {
  const { registerDevCommands } = await import('./commands/dev/index.js');
  registerDevCommands(program);
});

// Run observability — list, show, tail, replay
addLazyCommandGroup(program, 'run', 'Inspect and replay agent runs (observability)', async () => {
  const { registerRunCommands } = await import('./commands/run-cli/index.js');
  registerRunCommands(program);
});

// Cron — author and manage scheduled jobs (incl. watchdog + pre-check)
addLazyCommandGroup(program, 'cron', 'Author and manage scheduled cron jobs', async () => {
  const { registerCronCommands } = await import('./commands/cron-cli/index.js');
  registerCronCommands(program, { onRunComplete: finalizeHeadlessRun });
});

// Skills — browse, inspect telemetry, enable/disable installed SKILL.md packages
addLazyCommandGroup(program, 'skills', 'Browse and manage installed skill packages', async () => {
  const { registerSkillsCommands } = await import('./commands/skills-cli/index.js');
  registerSkillsCommands(program);
});

// DM pairing — approve, revoke, list, pending
addLazyCommand(
  program,
  'pairing',
  'Manage DM pairing security (allowlist for messaging channel senders)',
  async () => {
    const { createPairingCommand } = await import('./commands/pairing.js');
    return createPairingCommand();
  },
);

// Speculative shadow-workspace diagnostics
addLazyCommand(
  program,
  'shadow',
  'Inspect or run speculative validation in the persistent shadow worktree',
  async () => {
    const { createShadowCommand } = await import('./commands/shadow.js');
    return createShadowCommand();
  },
);

// Knowledge base management — add, list, show, search, remove, context
addLazyCommand(
  program,
  'knowledge',
  'Manage agent knowledge bases (Knowledge.md files injected as context)',
  async () => {
    const { createKnowledgeCommand } = await import('./commands/knowledge.js');
    return createKnowledgeCommand();
  },
);

// Wide Research — parallel agent workers for comprehensive research
addLazyCommand(
  program,
  'research',
  'Wide Research: spawn parallel agent workers to research a topic',
  async () => {
    const { createResearchCommand } = await import('./commands/research/index.js');
    return createResearchCommand();
  },
);

// Meeting intelligence — local transcript/media to grounded Markdown + JSON
addLazyCommand(
  program,
  'meeting',
  'Create grounded meeting notes from a local transcript, audio, or video file',
  async () => {
    const { createMeetingCommand } = await import('./commands/meeting.js');
    return createMeetingCommand();
  },
);

// Local Scrapling scraper — fast HTTP, stealth/Cloudflare, or dynamic rendering.
addLazyCommand(
  program,
  'scrape',
  'Scrape a web page locally with Scrapling (with web_fetch fallback)',
  async () => {
    const { createScrapeCommand } = await import('./commands/scrape.js');
    return createScrapeCommand();
  },
);

// Paper QA — grounded, cited answers over a local corpus of scientific PDFs
addLazyCommand(
  program,
  'papers',
  'Paper QA: ask a question over a corpus of scientific PDFs and get a grounded, cited answer',
  async () => {
    const { createPapersCommand } = await import('./commands/papers/index.js');
    return createPapersCommand();
  },
);

// AI-Scientist-lite (Phases 0-3) — human-gated, sandboxed experiment: single pass or bounded discovery loop (opt-in)
addLazyCommand(
  program,
  'science',
  'AI-Scientist-lite (EXPERIMENTAL, opt-in CODEBUDDY_AI_SCIENTIST=true): human-gated, sandboxed experiment — single pass or bounded best-first discovery loop (--loop)',
  async () => {
    const { createScienceCommand } = await import('./commands/science/index.js');
    return createScienceCommand();
  },
);

addLazyCommand(
  program,
  'gpu-worker',
  'Run the authenticated PanoWorld/LongCat GPU job worker',
  async () => {
    const { createGpuWorkerCommand } = await import('./commands/gpu-worker.js');
    return createGpuWorkerCommand();
  },
);

// Vision-training — synthetic perception curriculum: score robot vision vs
// self-labeled scenes to find where it's weak (opt-in CODEBUDDY_VISION_TRAIN=true)
addLazyCommand(
  program,
  'vision-train',
  'Synthetic perception-training loop (EXPERIMENTAL, opt-in CODEBUDDY_VISION_TRAIN=true): score the robot vision (YOLO) on labeled generated/real scenes → a weakness benchmark',
  async () => {
    const { createVisionTrainCommand } = await import('./commands/vision-train.js');
    return createVisionTrainCommand();
  },
);

// Krea 2 LoRA — character/style LoRA dataset + fal cloud train + local plan + ComfyUI install
addLazyCommand(
  program,
  'lora',
  'Krea 2 LoRA pipeline: init dataset, train cloud (fal, opt-in CODEBUDDY_LORA_TRAIN=true) or local plan, install into ComfyUI',
  async () => {
    const { createLoraCommand } = await import('./commands/lora.js');
    return createLoraCommand();
  },
);

// Planning Flow — OpenManus-compatible multi-agent orchestration
addLazyCommand(
  program,
  'flow',
  'Execute a multi-agent planning flow: plan → execute → synthesize',
  async () => {
    const { createFlowCommand } = await import('./commands/flow.js');
    return createFlowCommand();
  },
);

// Film producer — chain generated clips into a long-form film with transitions
addLazyCommand(
  program,
  'film',
  'Produce a long-form film from a scene plan: generate a clip per scene → montage with transitions + music → quality gate (resumable). Subcommands: generate|assemble|status',
  async () => {
    const { createFilmCommand } = await import('./commands/film.js');
    return createFilmCommand();
  },
);

addLazyCommand(
  program,
  'figma',
  'Import a Figma REST JSON export (or file key + token at call time) into React screens',
  async () => {
    const { createFigmaCommand } = await import('./commands/figma.js');
    return createFigmaCommand();
  },
);

// Goal Ralph loop — headless judge-gated auto-continue (Hermes Agent parity)
addLazyCommand(
  program,
  'goal',
  'Run the agent toward a standing goal until a judge model confirms it is done (Ralph loop)',
  async () => {
    const { createGoalCommand } = await import('./commands/goal-cli.js');
    return createGoalCommand();
  },
  async argv => {
    const { validateGoalCommandNumericOptions } = await import('./commands/goal-cli.js');
    validateGoalCommandNumericOptions(argv);
  },
);

// Dev-loop — boucle unifiée plan→exécute→vérifie(Verifier)→juge→décide (façon /loop)
addLazyCommand(
  program,
  'loop',
  'Autonomous development loop (plan → execute → verify → judge → decide) until proven done or budget exhausted',
  async () => {
    const { createLoopCommand } = await import('./commands/loop-cli.js');
    return createLoopCommand();
  },
  async argv => {
    const { validateLoopCommandNumericOptions } = await import('./commands/loop-cli.js');
    validateLoopCommandNumericOptions(argv);
  },
);

// Code Buddy 2.0 — durable mission intent + proof-carrying completion
addLazyCommand(
  program,
  'intent',
  'Inspect the current Intent Graph and secret-redacted Proof Ledger',
  async () => {
    const { createIntentCommand } = await import('./commands/intent.js');
    return createIntentCommand();
  },
);

// Code Buddy 2.0 — opt-in, repository-local living specifications
addLazyCommand(
  program,
  'intents',
  'Manage replayable intent specifications (EXPERIMENTAL, opt-in CODEBUDDY_INTENTS=true)',
  async () => {
    const { createIntentsCommand } = await import('./commands/intents.js');
    return createIntentsCommand();
  },
);

addLazyCommand(
  program,
  'replay',
  'Inspect, restore, or fork a time-travel session timeline',
  async () => {
    const { createReplayCommand } = await import('./commands/replay.js');
    return createReplayCommand();
  },
);

addLazyCommand(
  program,
  'share',
  'Export a saved session as a self-contained, shareable HTML replay',
  async () => {
    const { createShareCommand } = await import('./commands/share.js');
    return createShareCommand();
  },
);

addLazyCommand(
  program,
  'cost',
  'Aggregate saved-session cost and token usage by model, provider, or day',
  async () => {
    const { createCostCommand } = await import('./commands/cost.js');
    return createCostCommand();
  },
);

addLazyCommand(
  program,
  'forge',
  'Counterfactual Forge: compare competing strategies against one proof contract',
  async () => {
    const { createForgeCommand } = await import('./commands/forge.js');
    return createForgeCommand();
  },
);

addLazyCommand(
  program,
  'exchange',
  'Sovereign execution market: constitution, multi-LLM bids, Shadow Twin and proof-gated award',
  async () => {
    const { createExchangeCommand } = await import('./commands/exchange.js');
    return createExchangeCommand();
  },
);

addLazyCommand(
  program,
  'capsule',
  'Compile proven outcomes into proof-backed, multi-runtime portable workflows',
  async () => {
    const { createCapsuleCommand } = await import('./commands/capsule.js');
    return createCapsuleCommand();
  },
);

// Todo attention bias — Manus AI-inspired persistent task list
addLazyCommand(
  program,
  'todo',
  'Manage persistent task list (todo.md) — injected at end of every agent turn for focus',
  async () => {
    const { createTodosCommand } = await import('./commands/todos.js');
    return createTodosCommand();
  },
);

// Exec Policy — Codex-inspired command authorization (allow/deny/ask/sandbox + prefix rules)
addLazyCommand(
  program,
  'execpolicy',
  'Manage execution policy rules (allow/deny/ask/sandbox) for shell commands',
  async () => {
    const { createExecPolicyCommand } = await import('./commands/execpolicy.js');
    return createExecPolicyCommand();
  },
);

// Lessons — self-improvement loop (lessons learned injected per agent turn)
addLazyCommand(
  program,
  'lessons',
  'Manage lessons learned — self-improvement loop for recurring patterns (injected every turn)',
  async () => {
    const { createLessonsCommand } = await import('./commands/lessons.js');
    return createLessonsCommand();
  },
);

addLazyCommand(program, 'resources', 'Explicit network resource inventory and read-only health selection', async () => {
  const { createResourcesCommand } = await import('./commands/resources.js');
  return createResourcesCommand();
});

addLazyCommand(program, 'runtime', 'Inspect the installed code and active runtime evidence', async () => {
  const { createRuntimeCommand } = await import('./commands/runtime.js');
  return createRuntimeCommand();
});

// Spec — BMAD-inspired spec-driven, review-gated work pipeline
addLazyCommandGroup(
  program,
  'spec',
  'Spec-driven, review-gated work pipeline (durable stories; approve before implementing)',
  async () => {
    const { createSpecCommand } = await import('./commands/spec.js');
    program.addCommand(createSpecCommand());
  },
);

// User model — structured model of the user's working preferences (propose/review)
addLazyCommand(
  program,
  'user-model',
  'Manage the local user model — working preferences, propose/review (no silent write)',
  async () => {
    const { createUserModelCommand } = await import('./commands/user-model.js');
    return createUserModelCommand();
  },
);

// Update — channel-based update management (stable/beta/dev)
addLazyCommand(
  program,
  'update',
  'Update Code Buddy (switch channels: stable, beta, dev)',
  async () => {
    const { createUpdateCommand } = await import('./commands/update.js');
    return createUpdateCommand();
  },
);

// Tunnel — manage ngrok tunnels
addLazyCommand(
  program,
  'tunnel',
  'Manage ngrok tunnels for the Code Buddy remote gateway',
  async () => {
    const { createTunnelCommand } = await import('./commands/tunnel.js');
    return createTunnelCommand();
  },
);

// Nodes — companion app node management (macOS, iOS, Android)
addLazyCommandGroup(program, 'nodes', 'Manage companion app nodes (macOS, iOS, Android)', async () => {
  const { registerNodeCommands } = await import('./commands/cli/node-commands.js');
  registerNodeCommands(program);
});

// Secrets — encrypted vault for API keys and credentials
addLazyCommandGroup(program, 'secrets', 'Manage API keys and credentials (encrypted vault)', async () => {
  const { registerSecretsCommands } = await import('./commands/cli/secrets-command.js');
  registerSecretsCommands(program);
});

// Approvals — manage tool/action approval requests
addLazyCommandGroup(program, 'approvals', 'Manage tool/action approval requests', async () => {
  const { registerApprovalsCommands } = await import('./commands/cli/approvals-command.js');
  registerApprovalsCommands(program);
});

// Insights — token/cost/activity analytics (Hermes parity: `hermes insights`)
addLazyCommandGroup(program, 'insights', 'Token, cost, and activity analytics (read-only)', async () => {
  const { registerInsightsCommands } = await import('./commands/cli/insights-command.js');
  registerInsightsCommands(program);
});

// Bundles — group skills under one named slash-command (Hermes parity: `hermes bundles`)
addLazyCommandGroup(program, 'bundles', 'Group skills under a single named slash-command bundle', async () => {
  const { registerBundlesCommands } = await import('./commands/cli/bundles-command.js');
  registerBundlesCommands(program);
});

// Improve — recursive self-improvement engine (empirically-gated, reversible)
addLazyCommandGroup(program, 'improve', 'Recursive self-improvement: empirically validate and apply reversible learning improvements', async () => {
  const { registerImproveCommands } = await import('./commands/cli/improve-command.js');
  registerImproveCommands(program);
});

// Evolve — git-versioned evolutionary self-improvement (evaluate code variants, keep the best, human-gated)
addLazyCommandGroup(program, 'evolve', 'Git-versioned evolutionary self-improvement: evaluate code variants, keep the best (human-gated)', async () => {
  const { registerEvolveCommands } = await import('./commands/cli/evolve-command.js');
  registerEvolveCommands(program);
});

// LSP — Language Server Protocol diagnostics (Hermes parity: `hermes lsp`)
addLazyCommandGroup(program, 'lsp', 'Language Server Protocol diagnostics', async () => {
  const { registerLspCommands } = await import('./commands/cli/lsp-command.js');
  registerLspCommands(program);
});

// Proxy — OpenAI-compatible HTTP proxy for third-party clients (Hermes parity: `hermes proxy`)
addLazyCommandGroup(program, 'proxy', 'Start an OpenAI-compatible HTTP proxy in front of Code Buddy (for third-party clients)', async () => {
  const { registerProxyCommands } = await import('./commands/cli/proxy-command.js');
  registerProxyCommands(program);
});

// Deploy — one-click web publish (dry-run by default) + cloud config generators
addLazyCommandGroup(program, 'deploy', 'One-click web publish (Cloudflare Pages, Netlify; dry-run by default) and cloud config generators', async () => {
  const { registerDeployCommands } = await import('./commands/cli/deploy-command.js');
  registerDeployCommands(program);
});

// Provision — database + auth overlay for a generated web project (simulation by default)
addLazyCommandGroup(program, 'provision', 'Provision database and authentication onto a generated web project (simulation by default)', async () => {
  const { registerProvisionCommands } = await import('./commands/cli/provision-command.js');
  registerProvisionCommands(program);
});

// Backup — local backup management (Native Engine v2026.3.8 alignment)
registerBackupCommand(program, (msg) => cli.stdout(msg));
registerSensoryCommand(program, (msg) => cli.stdout(msg));

// Cloud — background agent tasks (Cursor/Codex parity)
program
  .command('cloud [subcommand] [args...]')
  .description('Manage cloud background agent tasks (submit, resume, status, list, cancel, logs)')
  .action(async (subcommand: string | undefined, args: string[]) => {
    const { handleCloud } = await import('./commands/handlers/cloud-handlers.js');
    const fullArgs = [subcommand || 'list', ...(args || [])];
    const result = await handleCloud(fullArgs, { waitForCompletion: true });
    // Cloud command output is pipeable (scripts often capture task IDs).
    if (result.entry?.content) cli.stdout(result.entry.content);
    if (result.failed) process.exitCode = 1;
  });

// Hidden child entry for per-task subprocess isolation (CODEBUDDY_CLOUD_SUBPROCESS).
// Runs a single previously-submitted cloud task to completion in its own process.
program
  .command('cloud-run-task <taskId>', { hidden: true })
  .option('--tasks-dir <dir>', 'task store directory')
  .action(async (taskId: string, options: { tasksDir?: string }) => {
    try {
      const { CloudAgentRunner } = await import('./cloud/cloud-agent-runner.js');
      const runner = new CloudAgentRunner(options.tasksDir);
      const config = runner.loadTaskConfig(taskId);
      if (!config) {
        cli.error(`No persisted config for cloud task '${taskId}'`);
        process.exitCode = 1;
        return;
      }
      const result = await runner.runTaskInProcess(taskId, config);
      if (result.status !== 'completed') process.exitCode = 1;
    } catch (err) {
      cli.error(`cloud-run-task failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });

// Completions — generate or install shell completion scripts
addLazyCommand(
  program,
  'completions',
  'Generate or install shell completion scripts (bash, zsh, fish, powershell)',
  async () => {
    const { createCompletionsCommand } = await import('./commands/cli/completions-command.js');
    return createCompletionsCommand();
  },
);

// Every command sees the connection options written before its name.
program.hook('preAction', async () => {
  const { apiKey, baseUrl, model } = program.opts<LaunchOptions>();
  if (!apiKey && !baseUrl && !model && !getConfigManager().getProfileConnection().provider) return;
  await (await import('./providers/launch-connection.js')).rememberLaunch({ apiKey, baseUrl, model });
});

installPermissionModeActionHook(program, async (mode) => {
  const { getPermissionModeManager } = await import('./security/permission-modes.js');
  // setMode announces the posture itself (INFO, escalated WARN for bypass);
  // a second line here rendered as a false "ERROR Permission mode: <mode>".
  getPermissionModeManager().setMode(mode);
});

// Apply the profile before parsing so it governs root chat, lazy subcommands,
// slash-command menus, tool selection, and `buddy --help` consistently.
process.argv = detachHeadlessSwitchFromFollowingOption(hoistPermissionModeOption(process.argv));
preloadRequestedProfile(process.argv);

function isRootHelpRequest(argv: readonly string[]): boolean {
  const args = argv.slice(2);
  if (!args.some((arg) => arg === '--help' || arg === '-h' || arg === '--help-all')) {
    return false;
  }

  const commandNames = new Set(program.commands.map((command) => command.name()));
  const { operands } = program.parseOptions(args);
  return !operands.some((operand) => commandNames.has(operand));
}

// Commander writes help and immediately calls process.exit(). The root help is
// larger than a macOS pipe buffer, so a slow reader can lose the queued suffix.
// It is fully registered here: write it once and let Node drain stdout naturally.
if (process.exitCode !== 1) {
  program.option('--help-all', 'show every command and advanced option');
  attachUnknownOptionHint(program, program);
  const gettingStartedHelp = `
Getting started:
  buddy onboard       Choose a provider and model
  buddy doctor        Check whether you are ready
  buddy whoami        Inspect authentication status
  buddy try           Run the isolated coding demo
  buddy               Start a conversation
`;
  removeCommands(program, getHiddenCliCommands());
  if (isRootHelpRequest(process.argv)) {
    // The first screen is a usable starting point. Profiles and --help-all
    // retain their complete command catalogue, without changing dispatch.
    if (!process.argv.includes('--help-all') && !process.argv.some(arg => arg === '--profile' || arg.startsWith('--profile='))) {
      const help = program.createHelp();
      const commands = new Set([
        'onboard', 'login', 'whoami', 'doctor', 'try', 'gui', 'config', 'session', 'run', 'dev', 'research', 'completions',
        'loop', 'improve', 'evolve', 'server', 'cost', 'install-gui', 'lessons', 'replay',
        'catalog', 'deploy', 'provision', 'figma', 'fleet',
      ]);
      const options = new Set([
        '--help', '--help-all', '--version', '--model', '--prompt', '--directory', '--permission-mode',
        '--security-mode', '--output-format', '--output-last-message', '--output-schema', '--max-tool-rounds',
        '--profile', '--continue', '--resume', '--quiet', '--channel',
      ]);
      program.configureHelp({
        visibleCommands: command => help.visibleCommands(command).filter(child => commands.has(child.name())),
        visibleOptions: command => help.visibleOptions(command).filter(option => options.has(option.long ?? '')),
      });
    }
    const rootHelp = program.createHelp();
    program.configureHelp({
      ...program.configureHelp(),
      formatHelp: (command, helper) => {
        const output = rootHelp.formatHelp(command, helper);
        if (command !== program) return output;
        const split = output.indexOf('\n\n');
        return split < 0 ? output : output.slice(0, split) + '\n' + gettingStartedHelp + output.slice(split);
      },
    });
    program.outputHelp();
    if (process.env.PERF_TIMING === 'true') logStartupMetrics();
  } else if (isSecretBoundaryEnabled()) {
    void program.parseAsync().catch(error => {
      process.stderr.write(`${boundaryDiagnostic(error)}\n`);
      process.exitCode = 1;
    });
  } else {
    program.parse();
  }
}
