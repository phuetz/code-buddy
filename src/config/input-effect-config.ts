/**
 * Validated configuration loader for the no-effect game input detector.
 * Keeps consecutive-action thresholds and volatile/clock field names in JSON.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';
import bundled from './defaults/input-effect-detector.json' with { type: 'json' };

export interface InputEffectConfig {
  /** Consecutive actions without state change before signaling unchanged/frozen (>= 1). */
  consecutiveThreshold: number;
  /** Maximum object nesting depth inspected when fingerprinting game state. */
  maxDepth: number;
  /** State property names ignored during fingerprinting (clock, FPS, input echo, etc.). */
  volatileKeys: readonly string[];
  /** State property names inspected to read the monotonic game clock. */
  clockKeys: readonly string[];
  /** Optional top-level state property carrying a precomputed game checksum. */
  checksumKey: string;
}

const ALLOWED_KEYS = new Set([
  'consecutiveThreshold',
  'maxDepth',
  'volatileKeys',
  'clockKeys',
  'checksumKey',
  'note',
]);

function expectRecord(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid input-effect config: ${where} must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`Invalid input-effect config: unknown field "${key}"`);
    }
  }
  return record;
}

function parseStringList(value: unknown, field: string, allowEmpty: boolean): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid input-effect config: "${field}" must be an array of strings`);
  }
  if (!allowEmpty && value.length === 0) {
    throw new Error(`Invalid input-effect config: "${field}" cannot be empty`);
  }
  return value.map((item, idx) => {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(
        `Invalid input-effect config: "${field}[${idx}]" must be a non-empty string`,
      );
    }
    return item.trim();
  });
}

export function parseInputEffectConfig(value: unknown): InputEffectConfig {
  const root = expectRecord(value, 'root');
  if (root.note !== undefined && (typeof root.note !== 'string' || !root.note.trim())) {
    throw new Error('Invalid input-effect config: "note" must be a non-empty string');
  }

  const threshold = root.consecutiveThreshold;
  if (
    typeof threshold !== 'number' ||
    !Number.isFinite(threshold) ||
    !Number.isInteger(threshold) ||
    threshold < 1 ||
    threshold > 1000
  ) {
    throw new Error(
      'Invalid input-effect config: "consecutiveThreshold" must be an integer in [1, 1000]',
    );
  }

  const maxDepth = root.maxDepth;
  if (
    typeof maxDepth !== 'number' ||
    !Number.isFinite(maxDepth) ||
    !Number.isInteger(maxDepth) ||
    maxDepth < 1 ||
    maxDepth > 64
  ) {
    throw new Error('Invalid input-effect config: "maxDepth" must be an integer in [1, 64]');
  }

  const checksumKey = root.checksumKey;
  if (typeof checksumKey !== 'string' || !checksumKey.trim()) {
    throw new Error('Invalid input-effect config: "checksumKey" must be a non-empty string');
  }

  return {
    consecutiveThreshold: threshold,
    maxDepth,
    volatileKeys: parseStringList(root.volatileKeys, 'volatileKeys', true),
    clockKeys: parseStringList(root.clockKeys, 'clockKeys', false),
    checksumKey: checksumKey.trim(),
  };
}

export function loadInputEffectConfig(env: NodeJS.ProcessEnv = process.env): InputEffectConfig {
  const defaults = parseInputEffectConfig(bundled);
  const home = env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir();
  const overlayPath = join(home, '.codebuddy', 'config', 'input-effect-detector.json');
  try {
    return parseInputEffectConfig(JSON.parse(readFileSync(overlayPath, 'utf8')));
  } catch (error) {
    if (!isMissingConfigFile(overlayPath, error)) {
      logger.warn(
        `Input-effect config overlay ignored: ${overlayPath} (${(error as Error).message})`,
      );
    }
    return defaults;
  }
}

export function resolveInputEffectConfig(
  overrides?: Partial<InputEffectConfig>,
  env: NodeJS.ProcessEnv = process.env,
): InputEffectConfig {
  const base = loadInputEffectConfig(env);
  if (!overrides) {
    return base;
  }
  const merged: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(overrides)) {
    if (val !== undefined) {
      merged[key] = val;
    }
  }
  return parseInputEffectConfig(merged);
}
