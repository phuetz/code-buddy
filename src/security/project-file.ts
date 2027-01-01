import fs from 'node:fs';
import path from 'node:path';
import { instructionFileRefusal } from '../context/instruction-file-guard.js';
import { type AtomicReadOptions, readJsonAtomicSync, readJsonAtomicSyncReadOnly } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import { restrictionPath } from './path-comparison.js';
import { allowProjectConfig, isGlobalConfigDir, isProjectConfigTrusted } from './project-trust-policy.js';

type PolicyName = 'config.toml' | 'approval-mode.json' | 'permissions.json';
type ConfigName = 'mcp.json' | 'mcp-profiles.json' | 'workspace.json' | 'mcp-servers.json' | 'ssh-hosts.json'
  | 'security.json' | 'autonomy.json' | 'channels.json' | 'settings.json' | 'moltbot-hooks.json' | 'feature-flags.json'
  | 'self-improvement/authored-tools.json' | `strategies/${string}.json`;

/** Only project knowledge is instruction text. Configuration needs approval before any read or recovery. */
/* eslint-disable no-redeclare -- TypeScript overloads for text, directory entries and JSON. */
export function readProjectFile(root: string, name: PolicyName | 'PROJECT_KNOWLEDGE.md'): string | undefined;
export function readProjectFile(root: string, name: 'strategies'): string[] | undefined;
export function readProjectFile<T>(root: string, name: ConfigName, valid?: (value: unknown) => value is T): T | undefined;
export function readProjectFile<T>(root: string, name: ConfigName | PolicyName | 'PROJECT_KNOWLEDGE.md' | 'strategies', valid?: (value: unknown) => value is T) {
  /* eslint-enable no-redeclare */
  const file = path.join(root, '.codebuddy', name);
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
    if (instructionFileRefusal(file, root, name !== 'PROJECT_KNOWLEDGE.md' && isGlobalConfigDir(root))) return;
    if (name === 'PROJECT_KNOWLEDGE.md') {
      return fs.readFileSync(file, 'utf8');
    }
    if (!allowProjectConfig(root, `.codebuddy/${name}`)) return;
    if (name === 'config.toml' || name === 'approval-mode.json' || name === 'permissions.json') return fs.readFileSync(file, 'utf8');
    if (name === 'strategies') return fs.readdirSync(file);
    if (name === 'settings.json' || name === 'autonomy.json' || name === 'feature-flags.json' || name.startsWith('strategies/') || name === 'self-improvement/authored-tools.json') {
      return readForEdit<T | undefined>(file, undefined, { mode: 0o600, isValid: valid });
    }
    const result = readJsonAtomicSyncReadOnly<T>(file, valid);
    if (result.status === 'ok') return result.value;
    logger.warn(`Ignoring unreadable configuration: ${file}`);
  } catch (error) {
    logger.warn(`Cannot read ${file}: ${String(error)}`);
  }
  return undefined;
}

/** Resolve a standard project path independently of the caller's current directory. */
export function projectRootFor(file: string, name: PolicyName | 'moltbot-hooks.json'): string | undefined {
  const absolute = path.resolve(file);
  const root = path.dirname(path.dirname(absolute));
  return restrictionPath(absolute).same(path.join(root, '.codebuddy', name)) ? root : undefined;
}

export function readPolicy(file: string, name: PolicyName): string | undefined {
  const root = projectRootFor(file, name);
  if (root) return readProjectFile(root, name);
  return fs.lstatSync(file, { throwIfNoEntry: false }) ? fs.readFileSync(file, 'utf8') : undefined;
}

/** Previews and explicit edits may inspect the original file but never follow a link outside the project. */
function checkLocation(file: string): void {
  const parent = path.dirname(path.resolve(file));
  if (restrictionPath(path.basename(parent)).same('.codebuddy') && instructionFileRefusal(file, path.dirname(parent), isGlobalConfigDir(path.dirname(parent)))) {
    throw new Error('Project configuration is outside its folder or protected');
  }
}

export function previewText(file: string): string {
  checkLocation(file);
  return fs.readFileSync(file, 'utf8');
}

export function previewJson<T>(file: string, valid?: (value: unknown) => value is T) {
  try { checkLocation(file); } catch { return { status: 'unreadable' as const }; }
  return readJsonAtomicSyncReadOnly<T>(file, valid);
}

export function readForEdit<T>(file: string, fallback: T, options?: AtomicReadOptions<T> & { persistRecovery?: boolean }): T {
  checkLocation(file);
  const folder = path.dirname(path.resolve(file));
  return readJsonAtomicSync(file, fallback, {
    ...options,
    allowRecovery(candidate) {
      if (restrictionPath(path.basename(folder)).same('.codebuddy') && !isProjectConfigTrusted(path.dirname(folder))) return false;
      return fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile() === true;
    },
  });
}

/** Commands are instruction text. Check the directory and each individual file. */
export async function readProjectCommand<T>(root: string, file: string, read: (path: string) => Promise<T>): Promise<T | undefined> {
  if (instructionFileRefusal(file, root, false)) return;
  return read(file);
}

export function emptyProjectDirectory(root: string, name: string): boolean {
  const dir = path.join(root, '.codebuddy', name);
  try { return !instructionFileRefusal(dir, root, false) && fs.readdirSync(dir).length === 0; }
  catch { return false; }
}
