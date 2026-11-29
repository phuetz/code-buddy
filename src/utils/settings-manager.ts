import { fallbackData, MODEL_DEFAULTS } from '../config/model-fallbacks.js';
import bundledFallbacks from '../config/data/fallbacks.json' with { type: 'json' };
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { logger } from "./logger.js";
import { normalizeBaseURL, DEFAULT_BASE_URL } from "./base-url.js";
import {
  getZodConfigValidator,
  UserSettingsSchema as _UserSettingsSchema,
  SettingsSchema as _SettingsSchema,
  AI_PROVIDERS,
  type UserSettings as ZodUserSettings,
  type Settings as ZodSettings,
} from "./config-validator.js";
import {
  ConfigResolver,
  getConfigResolver,
} from "../config/config-resolver.js";
import {
  ConnectionConfig,
  ConnectionProfile,
  ResolvedConfig,
  CLIOverrides,
  needsMigration,
  migrateSettings,
  mergeWithDefaults,
  validateConnectionConfig,
} from "../config/index.js";
import { shouldWriteProjectRuntimeFiles } from "./runtime-flags.js";
import { readJsonAtomicSync, writeJsonAtomicSync } from './atomic-write.js';

/**
 * User-level settings stored in ~/.codebuddy/user-settings.json
 * These are global settings that apply across all projects
 */
export interface UserSettings {
  apiKey?: string; // CodeBuddy API key
  baseURL?: string; // API base URL
  defaultModel?: string; // User's preferred default model
  models?: string[]; // Available models list
  provider?: string; // Active AI provider (grok, claude, openai, gemini)
  model?: string; // Current model override
  connection?: ConnectionConfig; // Connection profiles configuration
}

/**
 * Project-level settings stored in .codebuddy/settings.json
 * These are project-specific settings
 */
export interface ProjectSettings {
  model?: string; // Current model for this project
  mcpServers?: Record<string, unknown>; // MCP server configurations
  thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high'; // Gemini 3.x thinking depth
  goals?: {
    maxTurns?: number;
    judgeModel?: string;
    plannerModel?: string;
    judgeMaxTokens?: number;
    judgeTimeoutMs?: number;
  }; // Persistent goal continuation and judging settings
  /**
   * Project-instruction context-file loading (the AGENTS.md/CLAUDE.md/GEMINI.md
   * hierarchy). All fields optional; omitted keys fall back to defaults in
   * `src/context/instruction-excludes.ts` (`loadContextConfig`).
   */
  context?: {
    fileNames?: string[];     // accepted instruction filenames, in precedence order
    maxBytes?: number;        // startup hierarchy byte budget (default 32768)
    jitMaxBytes?: number;     // per-touch JIT byte budget (default 4096)
    importMaxBytes?: number;  // @import byte budget (default 50000)
    importMaxDepth?: number;  // @import recursion depth (default 5)
  };
}

/**
 * Default values for user settings
 */
const DEFAULT_USER_SETTINGS: Partial<UserSettings> = {
  baseURL: DEFAULT_BASE_URL,
  get defaultModel() {
    return MODEL_DEFAULTS.xai;
  },
  models: [...fallbackData.userSettingsModels],
};

const repairedEmptyUserSettings = new Set<string>();

/**
 * Default values for project settings
 */
const DEFAULT_PROJECT_SETTINGS: Partial<ProjectSettings> = {
  get model() {
    return MODEL_DEFAULTS.xai;
  },
};

/**
 * Test-only path overrides (TESTWRITE1, 2026-09-04). Never used in production —
 * every real call site constructs `SettingsManager` with zero arguments, which
 * keeps resolving `~/.codebuddy/user-settings.json` and
 * `<cwd>/.codebuddy/settings.json` exactly as before. Tests that need to
 * exercise the real (non-mocked) `atomic-write.js` writers — which reach past
 * a partial `fs` mock straight to `node:fs` — must point both paths at an
 * `mkdtemp` directory instead of writing through the repo/home singleton.
 */
export interface SettingsManagerOverrides {
  userSettingsPath?: string;
  projectSettingsPath?: string;
}

/**
 * Unified settings manager that handles both user-level and project-level settings
 */
export class SettingsManager {
  private static instance: SettingsManager;

  private userSettingsPath: string;
  private projectSettingsPath: string;
  private configResolver: ConfigResolver | null = null;

  private constructor(overrides: SettingsManagerOverrides = {}) {
    // User settings path: ~/.codebuddy/user-settings.json
    this.userSettingsPath = overrides.userSettingsPath ?? path.join(
      os.homedir(),
      ".codebuddy",
      "user-settings.json"
    );

    // Project settings path: .codebuddy/settings.json (in current working directory)
    this.projectSettingsPath = overrides.projectSettingsPath ?? path.join(
      process.cwd(),
      ".codebuddy",
      "settings.json"
    );
  }

  /**
   * Get singleton instance. `overrides` only takes effect the first time the
   * singleton is constructed (production call sites never pass it, so
   * behavior is unchanged); tests must reset the singleton first.
   */
  public static getInstance(overrides?: SettingsManagerOverrides): SettingsManager {
    if (!SettingsManager.instance) {
      SettingsManager.instance = new SettingsManager(overrides);
    }
    return SettingsManager.instance;
  }

  /**
   * Ensure directory exists for a given file path
   */
  private ensureDirectoryExists(filePath: string): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  /**
   * Read user settings when the file exists. Does not create defaults.
   * Diagnostics (`buddy doctor`) must not invent a grok profile on a
   * missing file or mistake a defaulted model for the user's selection.
   */
  public readUserSettingsIfPresent(options: { preserveMissingModelFields?: boolean } = {}): UserSettings | undefined {
    if (!fs.existsSync(this.userSettingsPath)) {
      return undefined;
    }
    return this.loadUserSettings(options);
  }

  /**
   * Load user settings from ~/.codebuddy/user-settings.json
   * Uses Zod validation for type safety and defaults
   */
  public loadUserSettings({ preserveMissingModelFields = false } = {}): UserSettings {
    try {
      if (!fs.existsSync(this.userSettingsPath)) {
        // Reading settings (including doctor) must not persist an unselected
        // cloud provider on a fresh local installation. Setup owns writes.
        return { ...DEFAULT_USER_SETTINGS };
      }

      const rawSettings = readJsonAtomicSync<unknown | null>(this.userSettingsPath, null, { mode: 0o600 });
      if (rawSettings === null) {
        if (preserveMissingModelFields) return {};
        if (!repairedEmptyUserSettings.has(this.userSettingsPath)) {
          repairedEmptyUserSettings.add(this.userSettingsPath);
          logger.warn('user-settings.json was empty or unreadable; restored defaults once', {
            path: this.userSettingsPath,
          });
        }
        this.saveUserSettings(DEFAULT_USER_SETTINGS);
        return { ...DEFAULT_USER_SETTINGS };
      }
      const omitDefaultModel = preserveMissingModelFields && !Object.hasOwn(Object(rawSettings), 'defaultModel');

      // Validate with Zod schema
      const validator = getZodConfigValidator();
      const result = validator.validate<ZodUserSettings>(rawSettings, 'user-settings.json');

      if (result.valid && result.data) {
        // Ensure legacy defaults remain populated (baseURL isn't defaulted in schema).
        return {
          apiKey: result.data.apiKey,
          baseURL: result.data.baseURL ?? DEFAULT_USER_SETTINGS.baseURL,
          defaultModel: omitDefaultModel ? undefined : result.data.defaultModel ?? DEFAULT_USER_SETTINGS.defaultModel,
          models: result.data.models ?? DEFAULT_USER_SETTINGS.models,
          provider: result.data.provider,
          model: result.data.model,
        };
      }

      // Log validation errors but still use the file with defaults
      for (const err of result.errors) {
        logger.warn(`User settings validation: ${err.path}: ${err.message}`);
      }

      // Merge with defaults to ensure all required fields exist
      const merged = { ...DEFAULT_USER_SETTINGS, ...(rawSettings as object) };
      if (omitDefaultModel) merged.defaultModel = undefined;
      return merged as UserSettings;
    } catch (error) {
      logger.warn(
        "Failed to load user settings",
        { error: error instanceof Error ? error.message : "Unknown error" }
      );
      return preserveMissingModelFields ? {} : { ...DEFAULT_USER_SETTINGS };
    }
  }

  /**
   * Save user settings to ~/.codebuddy/user-settings.json
   */
  public saveUserSettings(settings: Partial<UserSettings>): void {
    try {
      this.ensureDirectoryExists(this.userSettingsPath);

      // Read existing settings directly to avoid recursion
      let existingSettings: UserSettings = { ...DEFAULT_USER_SETTINGS };
      if (fs.existsSync(this.userSettingsPath)) {
        try {
          const parsed = readJsonAtomicSync<Record<string, unknown> | null>(this.userSettingsPath, null, {
            mode: 0o600,
            isValid: (value): value is Record<string, unknown> => Boolean(
              value && typeof value === 'object' && !Array.isArray(value),
            ),
          });
          if (parsed) existingSettings = { ...DEFAULT_USER_SETTINGS, ...parsed };
        } catch (_error) {
          // If file is corrupted, use defaults
          logger.warn("Corrupted user settings file, using defaults");
        }
      }

      const mergedSettings = { ...existingSettings, ...settings };

      writeJsonAtomicSync(this.userSettingsPath, mergedSettings, { mode: 0o600 });
    } catch (error) {
      logger.error(
        "Failed to save user settings:",
        error as Error
      );
      throw error;
    }
  }

  /**
   * Update a specific user setting
   */
  public updateUserSetting<K extends keyof UserSettings>(
    key: K,
    value: UserSettings[K]
  ): void {
    // Validate key
    if (!key || typeof key !== 'string') {
      throw new Error('Setting key is required and must be a non-empty string');
    }
    const validKeys: (keyof UserSettings)[] = ['apiKey', 'baseURL', 'defaultModel', 'models', 'provider', 'model'];
    if (!validKeys.includes(key)) {
      throw new Error(`Invalid setting key '${key}'. Valid keys are: ${validKeys.join(', ')}`);
    }

    // Type-specific validation
    if (key === 'apiKey' && value !== undefined && value !== null) {
      if (typeof value !== 'string') {
        throw new Error('API key must be a string. Got: ' + (typeof value));
      }
    }
    if (key === 'baseURL' && value !== undefined && value !== null) {
      value = normalizeBaseURL(value as string) as UserSettings[K];
    }
    if ((key === 'defaultModel' || key === 'model') && value !== undefined && value !== null) {
      if (typeof value !== 'string') {
        throw new Error('Model name must be a string');
      }
    }
    if (key === 'models' && value !== undefined && value !== null) {
      if (!Array.isArray(value)) {
        throw new Error('Models must be an array of strings');
      }
      for (const model of value as string[]) {
        if (typeof model !== 'string') {
          throw new Error('Each model in the models array must be a string');
        }
      }
    }
    if (key === 'provider' && value !== undefined && value !== null) {
      if (typeof value !== 'string') {
        throw new Error('Provider must be a string. Got: ' + (typeof value));
      }
      // Use the validated provider list from config-validator
      if (!AI_PROVIDERS.includes(value as typeof AI_PROVIDERS[number])) {
        throw new Error(`Invalid provider '${value}'. Valid providers are: ${AI_PROVIDERS.join(', ')}`);
      }
    }

    const settings = { [key]: value } as Partial<UserSettings>;
    this.saveUserSettings(settings);
  }

  /**
   * Get a specific user setting
   */
  public getUserSetting<K extends keyof UserSettings>(key: K): UserSettings[K] {
    const settings = this.loadUserSettings();
    return settings[key];
  }

  /**
   * Load project settings from .codebuddy/settings.json
   * Uses Zod validation for type safety and defaults
   */
  public loadProjectSettings(): ProjectSettings {
    try {
      if (!fs.existsSync(this.projectSettingsPath)) {
        return { ...DEFAULT_PROJECT_SETTINGS };
      }

      const rawSettings = readJsonAtomicSync<unknown | null>(this.projectSettingsPath, null, { mode: 0o600 });
      if (rawSettings === null) return { ...DEFAULT_PROJECT_SETTINGS };

      // Validate with Zod schema
      const validator = getZodConfigValidator();
      const result = validator.validate<ZodSettings>(rawSettings, 'settings.json');

      if (result.valid && result.data) {
        // Zod applies defaults
        return {
          model: result.data.model,
          // Include any additional fields from raw settings not in Zod schema
          ...(rawSettings as object),
        };
      }

      // Log validation errors but still use the file with defaults
      for (const err of result.errors) {
        logger.warn(`Project settings validation: ${err.path}: ${err.message}`);
      }

      // Merge with defaults
      return { ...DEFAULT_PROJECT_SETTINGS, ...(rawSettings as object) };
    } catch (error) {
      logger.warn(
        "Failed to load project settings",
        { error: error instanceof Error ? error.message : "Unknown error" }
      );
      return { ...DEFAULT_PROJECT_SETTINGS };
    }
  }

  /**
   * Save project settings to .codebuddy/settings.json
   */
  public saveProjectSettings(settings: Partial<ProjectSettings>, preserveAbsentModel = false): void {
    try {
      if (!shouldWriteProjectRuntimeFiles() && !fs.existsSync(this.projectSettingsPath)) {
        return;
      }

      this.ensureDirectoryExists(this.projectSettingsPath);

      // Read existing settings directly to avoid recursion
      let existingSettings: ProjectSettings = preserveAbsentModel ? {} : { ...DEFAULT_PROJECT_SETTINGS };
      if (fs.existsSync(this.projectSettingsPath)) {
        try {
          const parsed = readJsonAtomicSync<Record<string, unknown> | null>(this.projectSettingsPath, null, {
            mode: 0o600,
            isValid: (value): value is Record<string, unknown> => Boolean(
              value && typeof value === 'object' && !Array.isArray(value),
            ),
          });
          if (parsed) existingSettings = preserveAbsentModel ? parsed : { ...DEFAULT_PROJECT_SETTINGS, ...parsed };
        } catch (_error) {
          // If file is corrupted, use defaults
          logger.warn("Corrupted project settings file, using defaults");
        }
      }

      const mergedSettings = { ...existingSettings, ...settings };

      writeJsonAtomicSync(this.projectSettingsPath, mergedSettings, { mode: 0o600 });
    } catch (error) {
      logger.error(
        "Failed to save project settings:",
        error as Error
      );
      throw error;
    }
  }

  /**
   * Update a specific project setting
   */
  public updateProjectSetting<K extends keyof ProjectSettings>(
    key: K,
    value: ProjectSettings[K]
  ): void {
    const settings = { [key]: value } as Partial<ProjectSettings>;
    // MCP changes must not pin an otherwise unset project model.
    this.saveProjectSettings(settings, key === "mcpServers");
  }

  /**
   * Get a specific project setting
   */
  public getProjectSetting<K extends keyof ProjectSettings>(
    key: K
  ): ProjectSettings[K] {
    const settings = this.loadProjectSettings();
    return settings[key];
  }

  /**
   * Get the current model with proper fallback logic:
   * 1. Project-specific model setting
   * 2. User's explicit model override
   * 3. User's default model
   * 4. System default
   */
  public getCurrentModel(): string {
    // Prefer explicit project model only when it meaningfully overrides user settings.
    // Older defaults can pin new workspaces to Grok unintentionally.
    if (fs.existsSync(this.projectSettingsPath)) {
      const projectModel = this.getProjectSetting("model");
      if (projectModel) {
        const userModel = this.getUserSetting("model");
        const isDefaultProjectModel = projectModel === DEFAULT_PROJECT_SETTINGS.model
          || projectModel === bundledFallbacks.defaults.xai;
        if (!isDefaultProjectModel || !userModel) {
          return projectModel;
        }
      }
    }

    const userModel = this.getUserSetting("model");
    if (userModel) {
      return userModel;
    }

    const userDefaultModel = this.getUserSetting("defaultModel");
    if (userDefaultModel) {
      return userDefaultModel;
    }

    return DEFAULT_PROJECT_SETTINGS.model || MODEL_DEFAULTS.xai;
  }

  /**
   * Set the current model for the project
   */
  public setCurrentModel(model: string): void {
    // Validate model
    if (!model || typeof model !== 'string') {
      throw new Error('Model name is required and must be a non-empty string');
    }
    if (model.trim().length === 0) {
      throw new Error('Model name cannot be empty or whitespace only');
    }
    if (model.length > 100) {
      throw new Error('Model name must not exceed 100 characters');
    }
    this.updateProjectSetting("model", model);
  }

  /**
   * Get available models list from user settings
   */
  public getAvailableModels(): string[] {
    const models = this.getUserSetting("models");
    return models || DEFAULT_USER_SETTINGS.models || [];
  }

  /**
   * Get API key from user settings or environment
   * @deprecated Use getResolvedConfig() instead for proper priority handling
   */
  public getApiKey(): string | undefined {
    // First check environment variable
    const envApiKey = process.env.GROK_API_KEY;
    if (envApiKey) {
      return envApiKey;
    }

    // Then check user settings
    return this.getUserSetting("apiKey");
  }

  /**
   * Get base URL from user settings or environment
   * @deprecated Use getResolvedConfig() instead for proper priority handling
   */
  public getBaseURL(): string {
    // First check environment variable
    const envBaseURL = process.env.GROK_BASE_URL;
    if (envBaseURL) {
      try {
        return normalizeBaseURL(envBaseURL);
      } catch (error) {
        logger.warn('Ignoring invalid GROK_BASE_URL, falling back to settings/default', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Then check user settings
    const userBaseURL = this.getUserSetting("baseURL");
    if (userBaseURL) {
      try {
        return normalizeBaseURL(userBaseURL);
      } catch (error) {
        logger.warn('Ignoring invalid baseURL in user settings, falling back to default', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return DEFAULT_USER_SETTINGS.baseURL || DEFAULT_BASE_URL;
  }

  // ============================================================================
  // Connection Profile Methods (Phase 7)
  // ============================================================================

  /**
   * Get or initialize the ConfigResolver
   */
  private getResolver(): ConfigResolver {
    if (!this.configResolver) {
      const settings = this.loadUserSettings();

      // Check if migration is needed
      if (needsMigration(settings) && !settings.connection) {
        logger.info("Migrating settings to new profile format...");
        const migrated = migrateSettings(settings);
        this.saveUserSettings(migrated);
        this.configResolver = getConfigResolver();
        if (migrated.connection) {
          this.configResolver.fromConfig(migrated.connection);
        }
      } else if (settings.connection) {
        // Use existing connection config
        const validatedConfig = validateConnectionConfig(
          mergeWithDefaults(settings.connection)
        );
        this.configResolver = getConfigResolver();
        this.configResolver.fromConfig(validatedConfig);
      } else {
        // No connection config, use defaults
        this.configResolver = getConfigResolver();
      }
    }
    return this.configResolver;
  }

  /**
   * Get resolved configuration with proper priority handling
   *
   * Priority (highest to lowest):
   * 1. CLI arguments
   * 2. Active profile
   * 3. Environment variables (fallback)
   * 4. Built-in defaults
   */
  public getResolvedConfig(cliOverrides?: CLIOverrides): ResolvedConfig {
    return this.getResolver().resolve(cliOverrides);
  }

  /**
   * Get all available connection profiles
   */
  public getProfiles(): ConnectionProfile[] {
    return this.getResolver().getProfiles();
  }

  /**
   * Get enabled connection profiles only
   */
  public getEnabledProfiles(): ConnectionProfile[] {
    return this.getResolver().getEnabledProfiles();
  }

  /**
   * Get the active profile
   */
  public getActiveProfile(): ConnectionProfile | undefined {
    return this.getResolver().getActiveProfile();
  }

  /**
   * Get the active profile ID
   */
  public getActiveProfileId(): string {
    return this.getResolver().getActiveProfileId();
  }

  /**
   * Switch to a different connection profile
   */
  public setActiveProfile(profileId: string): boolean {
    const resolver = this.getResolver();
    const success = resolver.setActiveProfile(profileId);

    if (success) {
      // Persist to user settings
      const settings = this.loadUserSettings();
      if (!settings.connection) {
        settings.connection = resolver.toConfig();
      } else {
        settings.connection.activeProfileId = profileId;
      }
      this.saveUserSettings(settings);
    }

    return success;
  }

  /**
   * Add a new connection profile
   */
  public addProfile(profile: ConnectionProfile): void {
    const resolver = this.getResolver();
    resolver.addProfile(profile);

    // Persist to user settings
    const settings = this.loadUserSettings();
    settings.connection = resolver.toConfig();
    this.saveUserSettings(settings);
  }

  /**
   * Update an existing profile
   */
  public updateProfile(profileId: string, updates: Partial<ConnectionProfile>): boolean {
    const resolver = this.getResolver();
    const success = resolver.updateProfile(profileId, updates);

    if (success) {
      // Persist to user settings
      const settings = this.loadUserSettings();
      settings.connection = resolver.toConfig();
      this.saveUserSettings(settings);
    }

    return success;
  }

  /**
   * Remove a connection profile
   */
  public removeProfile(profileId: string): boolean {
    const resolver = this.getResolver();
    const success = resolver.removeProfile(profileId);

    if (success) {
      // Persist to user settings
      const settings = this.loadUserSettings();
      settings.connection = resolver.toConfig();
      this.saveUserSettings(settings);
    }

    return success;
  }

  /**
   * Auto-detect available local servers
   */
  public async detectLocalServers(): Promise<Array<{ profileId: string; available: boolean; error?: string }>> {
    return this.getResolver().autoDetectLocalServers();
  }

  /**
   * Test connection for the active profile
   */
  public async testConnection(): Promise<{ available: boolean; error?: string; responseTime?: number }> {
    return this.getResolver().testConnection();
  }

  /**
   * Get connection configuration
   */
  public getConnectionConfig(): ConnectionConfig {
    return this.getResolver().toConfig();
  }

  /**
   * Update connection configuration
   */
  public updateConnectionConfig(config: Partial<ConnectionConfig>): void {
    const resolver = this.getResolver();
    const currentConfig = resolver.toConfig();
    const mergedConfig = {
      ...currentConfig,
      ...config,
      profiles: config.profiles || currentConfig.profiles,
    };
    resolver.fromConfig(mergedConfig);

    // Persist to user settings
    const settings = this.loadUserSettings();
    settings.connection = mergedConfig;
    this.saveUserSettings(settings);
  }

  /**
   * Reset connection config to defaults
   */
  public resetConnectionConfig(): void {
    this.configResolver = null; // Force re-initialization
    const settings = this.loadUserSettings();
    delete settings.connection;
    this.saveUserSettings(settings);
  }
}

/**
 * Convenience function to get the singleton instance. `overrides` is
 * test-only (see {@link SettingsManagerOverrides}) and has no effect on any
 * production call site, which always calls this with zero arguments.
 */
export function getSettingsManager(overrides?: SettingsManagerOverrides): SettingsManager {
  return SettingsManager.getInstance(overrides);
}
