import { isLocalOnly } from '../providers/model-egress.js';
/**
 * Telemetry opt-in.
 *
 * Collection is off unless the user turns it on (`/telemetry on` or an
 * explicit `telemetry.enabled: true` in .codebuddy/settings.json).
 * `DO_NOT_TRACK=1` disables collection even when that setting says on.
 *
 * When telemetry is disabled:
 * - Sentry DSN is not initialized
 * - OTEL exporter is not started
 * - No error reports or traces are sent
 * - No installation identifier is created here
 */

import fs from 'fs-extra';
import * as path from 'path';
import { approvedProjectSettings } from '../security/project-settings.js';
import { logger } from './logger.js';
import { readJsonAtomicSync, writeJsonAtomicSync } from './atomic-write.js';

export interface TelemetryConfig {
  enabled: boolean;
  level: 'full' | 'errors-only' | 'none';
}

const DEFAULT_TELEMETRY_CONFIG: TelemetryConfig = {
  enabled: false,
  level: 'none',
};

const TELEMETRY_LEVELS = ['full', 'errors-only', 'none'] as const;

/** `DO_NOT_TRACK=1` wins over a saved opt-in. Other values do not. */
export function isDoNotTrack(): boolean {
  return process.env.DO_NOT_TRACK === '1';
}

/** In-memory cache of the telemetry config */
let cachedConfig: TelemetryConfig | null = null;

/**
 * Get the path to the settings.json file.
 */
function getSettingsPath(): string {
  return path.join(process.cwd(), '.codebuddy', 'settings.json');
}

/**
 * Read the telemetry config from .codebuddy/settings.json.
 */
export function getTelemetryConfig(): TelemetryConfig {
  if (cachedConfig) return { ...cachedConfig };

  try {
    const data = approvedProjectSettings(process.cwd(), 'settings.json', readJsonAtomicSync<Record<string, unknown>>(getSettingsPath(), {}, {
      persistRecovery: false,
      isValid: (value): value is Record<string, unknown> => Boolean(
        value && typeof value === 'object' && !Array.isArray(value),
      ),
    }));
    if (data.telemetry && typeof data.telemetry === 'object') {
        const stored = data.telemetry as Record<string, unknown>;
        const enabled = typeof stored.enabled === 'boolean'
          ? stored.enabled
          : DEFAULT_TELEMETRY_CONFIG.enabled;
        const level = TELEMETRY_LEVELS.includes(stored.level as TelemetryConfig['level'])
          ? stored.level as TelemetryConfig['level']
          : (enabled ? 'full' : DEFAULT_TELEMETRY_CONFIG.level);
        cachedConfig = { enabled, level };
        return { ...cachedConfig };
    }
  } catch {
    // Settings file doesn't exist or is invalid
  }

  cachedConfig = { ...DEFAULT_TELEMETRY_CONFIG };
  return { ...cachedConfig };
}

/**
 * Set whether telemetry is enabled.
 */
export function setTelemetryEnabled(enabled: boolean): void {
  const config = getTelemetryConfig();
  config.enabled = enabled;
  if (!enabled) {
    config.level = 'none';
  } else if (config.level === 'none') {
    config.level = 'full';
  }
  saveTelemetryConfig(config);
}

/**
 * Set the telemetry level.
 */
export function setTelemetryLevel(level: 'full' | 'errors-only' | 'none'): void {
  const config = getTelemetryConfig();
  config.level = level;
  config.enabled = level !== 'none';
  saveTelemetryConfig(config);
}

/**
 * Check if telemetry is currently enabled.
 */
export function isTelemetryEnabled(): boolean {
  if (isLocalOnly() || isDoNotTrack()) return false;
  const config = getTelemetryConfig();
  return config.enabled && config.level !== 'none';
}

/**
 * Save telemetry config to .codebuddy/settings.json.
 */
function saveTelemetryConfig(config: TelemetryConfig): void {
  try {
    const settingsPath = getSettingsPath();
    let data: Record<string, unknown> = {};

    data = readJsonAtomicSync<Record<string, unknown>>(settingsPath, {}, {
      mode: 0o600,
      isValid: (value): value is Record<string, unknown> => Boolean(
        value && typeof value === 'object' && !Array.isArray(value),
      ),
    });

    data.telemetry = {
      enabled: config.enabled,
      level: config.level,
    };

    fs.ensureDirSync(path.dirname(settingsPath));
    writeJsonAtomicSync(settingsPath, data, { mode: 0o600 });

    // Update cache
    cachedConfig = { ...config };

    logger.debug('Telemetry config saved', { config });
  } catch (err) {
    logger.error('Failed to save telemetry config', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Reset the cached config (useful for testing).
 */
export function resetTelemetryCache(): void {
  cachedConfig = null;
}
