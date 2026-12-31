import { previewText } from './project-file.js';
/**
 * The settings files of a project (`settings.json`, `settings.local.json`,
 * `config.toml` of its `.codebuddy/`) are chosen by its repository. Every loader
 * passes what it read through here, and nowhere else: a new setting is ignored in
 * a folder nobody approved, unless it is listed below.
 */
import * as fs from 'fs';
import * as path from 'path';
import { allowProjectConfig } from './project-trust-policy.js';

/** How the screen looks. */
const HARMLESS = new Set(['theme', 'ui']);

function visualEntry([key, value]: [string, unknown]): boolean {
  // SecretRef traverses nested arrays and objects, including custom sources.
  return HARMLESS.has(key) && !/\$\{|op:\/\//.test(JSON.stringify(value) ?? '');
}

export function onlyVisualSettings(settings: object): boolean {
  return Object.entries(settings).every(visualEntry);
}

export function approvedProjectSettings<T extends object>(projectDir: string, name: string, settings: T): T {
  if (onlyVisualSettings(settings)) return settings;
  if (allowProjectConfig(projectDir, `.codebuddy/${name}`)) return settings;
  return Object.fromEntries(Object.entries(settings).filter(visualEntry)) as T;
}

/** The JSON settings of a project, as far as it is approved. Throws on a damaged file. */
export function readProjectSettings(projectDir: string, name = 'settings.json'): Record<string, unknown> {
  const file = path.join(projectDir, '.codebuddy', name);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return {};
  const settings = JSON.parse(previewText(file)) as unknown;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return {};
  return approvedProjectSettings(projectDir, name, settings as Record<string, unknown>);
}
