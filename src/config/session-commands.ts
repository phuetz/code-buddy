/**
 * Réglages des commandes de session `/resume` et `/doctor`.
 *
 * Valeurs par défaut validées dans `data/session-commands.json`, surcharge
 * partielle facultative dans `~/.codebuddy/session-commands.json` (même
 * forme, clés connues seulement). Une surcharge invalide est refusée avec un
 * avertissement unique et les valeurs livrées restent en vigueur.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import bundled from './data/session-commands.json' with { type: 'json' };
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';

export type SessionCommandsConfig = typeof bundled;

function mergeValidated(base: unknown, update: unknown, key: string): unknown {
  if (typeof base === 'boolean') {
    if (typeof update !== 'boolean') throw new Error(`Invalid session-commands boolean: ${key}`);
    return update;
  }
  if (typeof base === 'string') {
    if (typeof update !== 'string' || !update.trim()) throw new Error(`Invalid session-commands string: ${key}`);
    return update;
  }
  if (typeof base === 'number') {
    if (typeof update !== 'number' || !Number.isInteger(update) || update <= 0) {
      throw new Error(`Invalid session-commands number: ${key}`);
    }
    return update;
  }
  if (Array.isArray(base)) {
    if (!Array.isArray(update) || !update.length) throw new Error(`Invalid session-commands list: ${key}`);
    return update.map((item, index) => mergeValidated(base[0], item, `${key}.${index}`));
  }
  if (!base || typeof base !== 'object' || !update || typeof update !== 'object' || Array.isArray(update)) {
    throw new Error(`Invalid session-commands section: ${key}`);
  }
  const result = { ...base } as Record<string, unknown>;
  for (const [name, value] of Object.entries(update)) {
    if (!Object.hasOwn(result, name)) throw new Error(`Unknown session-commands key: ${key}.${name}`);
    result[name] = mergeValidated(result[name], value, `${key}.${name}`);
  }
  return result;
}

/** Fusionne une surcharge partielle avec les valeurs livrées ; lève si elle est invalide. */
export function parseSessionCommandsConfig(overlay: unknown = {}): SessionCommandsConfig {
  const config = mergeValidated(bundled, overlay, 'session-commands') as SessionCommandsConfig;
  new RegExp(config.resume.defaultNamePattern);
  if (config.resume.pickerLimit > config.resume.scanLimit) {
    throw new Error('Invalid session-commands: resume.pickerLimit exceeds resume.scanLimit');
  }
  if (config.doctor.ollamaTimeoutMs > 2 ** 31 - 1) throw new Error('Invalid session-commands: doctor.ollamaTimeoutMs');
  return config;
}

/** Chemin de la surcharge utilisateur. */
export function sessionCommandsOverlayPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = bundled.locations.homeEnv.map((name) => env[name]?.trim()).find(Boolean) ?? homedir();
  return join(home, ...bundled.locations.directory, bundled.locations.filename);
}

let warned = false;

/** Lit la configuration à chaque appel (la surcharge peut changer pendant la session). */
export function loadSessionCommandsConfig(env: NodeJS.ProcessEnv = process.env): SessionCommandsConfig {
  const defaults = parseSessionCommandsConfig({});
  const file = sessionCommandsOverlayPath(env);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (isMissingConfigFile(file, error)) return defaults;
    if (!warned) { warned = true; logger.warn(`session-commands: ${file} illisible, valeurs livrées utilisées`); }
    return defaults;
  }
  try {
    return parseSessionCommandsConfig(JSON.parse(text));
  } catch (error) {
    if (!warned) {
      warned = true;
      logger.warn(`session-commands: surcharge ${file} refusée (${error instanceof Error ? error.message : String(error)}), valeurs livrées utilisées`);
    }
    return defaults;
  }
}

/** Tests seulement : réarme l'avertissement unique. */
export function resetSessionCommandsWarningForTests(): void {
  warned = false;
}
