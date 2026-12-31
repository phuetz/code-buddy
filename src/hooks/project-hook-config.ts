import { previewText } from '../security/project-file.js';
/** Single disk entry point for hook configurations, independent of format. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getTrustFolderManager } from '../security/trust-folders.js';
import { instructionFileRefusal } from '../context/instruction-file-guard.js';
import { isProjectConfigTrusted } from '../security/project-trust.js';
import { ShellEnvPolicy } from '../security/shell-env-policy.js';
import { logger } from '../utils/logger.js';

interface HookSource { directory: string; file: string }
const sources = new WeakMap<object, HookSource>();
const warned = new Set<string>();

export function canExecuteHooksAt(directory: string, file?: string): boolean {
  try {
    const canonical = fs.realpathSync(directory);
    const target = file ? fs.realpathSync(file) : canonical;
    // A trusted directory must not import executable config through a link
    // to an unapproved location, including links under the user's HOME.
    const inside = target === canonical || target.startsWith(canonical + path.sep);
    if (inside && canonical === fs.realpathSync(os.homedir())) return true;
    if (inside && ((getTrustFolderManager().isExplicitlyTrusted(directory) && getTrustFolderManager().isExplicitlyTrusted(target)) || isProjectConfigTrusted(directory))) return true;
    if (!warned.has(directory)) {
      warned.add(directory);
      logger.warn(`[user-hooks] Project hooks disabled for unapproved folder ${directory}. Approve it by adding this folder to "folders" in ~/.codebuddy/trusted-folders.json, then restart Code Buddy.`);
    }
  } catch {
    return false;
  }
  return false;
}

function remember(value: unknown, source: HookSource): void {
  if (!value || typeof value !== 'object') return;
  sources.set(value, source);
  for (const child of Object.values(value)) remember(child, source);
}

export function loadHookConfig<T>(directory: string, file = path.join(directory, '.codebuddy', 'hooks.json')): T | null {
  if (!fs.existsSync(file) || !canExecuteHooksAt(directory, file) || instructionFileRefusal(file, directory, false)) return null;
  try {
    const config: unknown = JSON.parse(previewText(file));
    if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
    remember(config, { directory, file });
    return config as T;
  } catch {
    logger.warn('[hooks] Failed to parse hook configuration');
    return null;
  }
}

/** Retain provenance when a format adapter normalizes a loaded definition. */
export function inheritHookSource<T extends object>(copy: T, original: object): T {
  const source = sources.get(original);
  if (source) sources.set(copy, source);
  return copy;
}

/** Recheck explicit approval at execution, including after revocation. */
export function canExecuteLoadedHook(hook: object): boolean {
  const source = sources.get(hook);
  return !source || canExecuteHooksAt(source.directory, source.file);
}

/** Only the approved command is shell source. Context stays on stdin and in env. */
export function hookShell(command: string) {
  return process.platform === 'win32'
    ? {
        executable: process.env.ComSpec ?? 'cmd.exe',
        args: ['/d', '/v:off', '/s', '/c', `"${command}"`],
        options: { windowsVerbatimArguments: true },
      }
    : { executable: 'sh', args: ['-c', command], options: {} };
}

export function buildHookEnv(): NodeJS.ProcessEnv {
  return new ShellEnvPolicy().buildEnv();
}
