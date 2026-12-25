import { onlyVisualSettings } from './project-settings.js';
import { previewText, emptyProjectDirectory } from './project-file.js';
/**
 * Project folder trust — audit of 2026-10-21, finding 1.
 *
 * A repository's `.codebuddy/` can carry configuration that runs commands or
 * widens the policy: hooks (`hooks.json`), MCP servers (`mcp.json`,
 * `settings.json` `mcpServers`), `permissions.allow`, `trustedPlugins`,
 * `autonomy.json`. Opening a cloned repository used to execute all of it at
 * once, with the whole process environment (provider keys, channel tokens).
 *
 * That configuration is now loaded only from a folder the operator trusted:
 * - `buddy trust [dir]` (or the interactive question asked once by the CLI),
 *   recorded OUTSIDE the repository in `~/.codebuddy/trusted-projects.json`,
 *   keyed by real path; a subfolder of a trusted folder is trusted;
 * - `CODEBUDDY_TRUST_PROJECT=true` for one process (CI, fleet lanes) — ignored
 *   when the folder's own `.env` declares it.
 * Neither can be set by the repository. The user's own `~/.codebuddy` is the
 * global configuration and always applies. There is no implicit trust of the
 * current directory and no test-mode switch.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { logger } from '../utils/logger.js';
import { operatorOnlyEnvValue } from './operator-env-snapshot.js';
import { writeJsonAtomicSync } from '../utils/atomic-write.js';
import { isMissingConfigFile } from '../utils/config-file.js';
import { canonicalViaExistingAncestor } from './protected-project-paths.js';
import { isPathInside, isSamePath } from './path-comparison.js';

export const PROJECT_TRUST_ENV = 'CODEBUDDY_TRUST_PROJECT' as const;

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

const warned = new Set<string>();

function trustFile(): string {
  return path.join(os.homedir(), '.codebuddy', 'trusted-projects.json');
}

function canonical(dir: string): string {
  const resolved = path.resolve(dir);
  return canonicalViaExistingAncestor(resolved) ?? resolved;
}

/**
 * Spellings under which `dir` may be recorded. Up to 2.3 Windows kept the drive
 * letter or abbreviated name it was given: those decisions stay valid, and can
 * still be revoked. The stored entry itself is never resolved again to grant trust.
 */
function recordedForms(dir: string): string[] {
  const real = canonical(dir);
  if (process.platform !== 'win32') return [real];
  const resolved = path.resolve(dir);
  let existing = resolved;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  try {
    return [...new Set([real, path.resolve(fs.realpathSync(existing), path.relative(existing, resolved))])];
  } catch {
    return [real];
  }
}

/**
 * Whether a recorded entry names `dir`, for removing or replacing it only. Resolving the stored
 * entry is safe here because it can take trust away, never grant it.
 */
function recordsFolder(entry: string, forms: string[]): boolean {
  return forms.some((form) => isSamePath(entry, form)) || isSamePath(canonical(entry), forms[0] ?? '');
}

function readTrusted(): string[] {
  const file = trustFile();
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as { folders?: unknown };
    return Array.isArray(parsed.folders)
      ? parsed.folders.filter((entry): entry is string => typeof entry === 'string' && path.isAbsolute(entry))
      : [];
  } catch (error) {
    const key = `trust-file\u0000${file}`;
    if (!isMissingConfigFile(file, error) && !warned.has(key)) {
      warned.add(key);
      logger.warn(`Failed to load trusted projects: ${error instanceof Error ? error.message : String(error)}`);
    }
    return [];
  }
}

function writeTrusted(folders: string[]): void {
  fs.mkdirSync(path.dirname(trustFile()), { recursive: true });
  writeJsonAtomicSync(trustFile(), { version: 1, folders }, { mode: 0o600 });
}

/**
 * True when `projectDir` is the home directory, whose `.codebuddy` is the user's own configuration.
 * Compares the folders themselves: `.codebuddy` belongs to the project and may be a link.
 */
export function isGlobalConfigDir(projectDir: string): boolean {
  return isSamePath(canonical(projectDir), canonical(os.homedir()));
}

/** Personal and approved project modules, each physical directory at most once. */
export function moduleDirectories(kind: 'extensions' | 'plugins'): string[] {
  const home = path.join(os.homedir(), '.codebuddy', kind);
  const local = path.join(process.cwd(), '.codebuddy', kind);
  if (!isProjectConfigTrusted(process.cwd()) || isSamePath(canonical(home), canonical(local))) return [home];
  return kind === 'plugins' ? [home, local] : [local, home];
}

/**
 * Library use (no CLI entry, so no operator snapshot): a `.env` of the folder
 * or of cwd that declares the variable makes it ambiguous, so it is ignored.
 * Parsed with dotenv's own parser, so every syntax it accepts (`=`, `: `,
 * `export`) is recognised.
 */
function envOverrideFromProjectFile(projectDir: string): string | null {
  for (const dir of new Set([path.resolve(projectDir), process.cwd()])) {
    const file = path.join(dir, '.env');
    try {
      if (Object.prototype.hasOwnProperty.call(dotenv.parse(fs.readFileSync(file)), PROJECT_TRUST_ENV)) return file;
    } catch {
      /* no .env */
    }
  }
  return null;
}

function warnIgnoredOverride(reason: string): void {
  if (warned.has(`env\u0000${reason}`)) return;
  warned.add(`env\u0000${reason}`);
  logger.warn(`${PROJECT_TRUST_ENV} is ignored: ${reason}. Use \`buddy trust\` instead.`);
}

/**
 * Whether the operator (not a `.env` file) set CODEBUDDY_TRUST_PROJECT=true.
 * The CLI entries snapshot the variable before loading any `.env`
 * (`operator-env-snapshot.ts`); without a snapshot, an explicit `env` or the
 * current environment is read, minus a value declared by a `.env` of the folder.
 */
function operatorTrustsAllProjects(projectDir: string, env: NodeJS.ProcessEnv): boolean {
  const snapshot = env === process.env ? operatorOnlyEnvValue(PROJECT_TRUST_ENV) : null;
  if (snapshot !== null) {
    const truthy = TRUTHY.has((snapshot ?? '').trim().toLowerCase());
    if (!truthy && TRUTHY.has((env[PROJECT_TRUST_ENV] ?? '').trim().toLowerCase())) {
      warnIgnoredOverride('it was not set by the operator (a .env file cannot set it)');
    }
    return truthy;
  }
  if (!TRUTHY.has((env[PROJECT_TRUST_ENV] ?? '').trim().toLowerCase())) return false;
  const declaredBy = envOverrideFromProjectFile(projectDir);
  if (!declaredBy) return true;
  warnIgnoredOverride(`${declaredBy} declares it, and a repository must not trust itself`);
  return false;
}

/** Whether the executable configuration of `projectDir/.codebuddy` may be loaded. */
export function isProjectConfigTrusted(projectDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (operatorTrustsAllProjects(projectDir, env)) return true;
  if (isGlobalConfigDir(projectDir)) return true;
  const forms = recordedForms(projectDir);
  return readTrusted().some((folder) => forms.some((form) => isSamePath(form, folder) || isPathInside(form, folder)));
}

export type TrustResult = { ok: true; folder: string } | { ok: false; reason: string };

/** Record `dir` (real path) as trusted. `/` and HOME are refused: too broad. */
export function trustProject(dir: string): TrustResult {
  const real = canonical(dir);
  if (isSamePath(real, path.parse(real).root)) {
    return { ok: false, reason: `refusing to trust the filesystem root ${real}` };
  }
  if (isSamePath(real, canonical(os.homedir()))) {
    return { ok: false, reason: 'refusing to trust the whole home directory; trust each project instead' };
  }
  const folders = readTrusted();
  // One entry per folder: a former spelling left behind would survive a revocation.
  const forms = recordedForms(dir);
  const others = folders.filter((folder) => !recordsFolder(folder, forms));
  if (others.length !== folders.length - 1 || !folders.some((folder) => isSamePath(folder, real))) {
    writeTrusted([...others, real]);
  }
  warned.clear();
  return { ok: true, folder: real };
}

/** Forget the trust decision recorded for exactly `dir`. */
export function revokeProjectTrust(dir: string): boolean {
  const forms = recordedForms(dir);
  const folders = readTrusted();
  const kept = folders.filter((folder) => !recordsFolder(folder, forms));
  if (kept.length === folders.length) return false;
  writeTrusted(kept);
  return true;
}

export function listTrustedProjects(): string[] {
  return readTrusted();
}

/**
 * Loader gate: true when `what` (e.g. `.codebuddy/hooks.json`) of `projectDir`
 * may be loaded. Otherwise warns once per folder and item, naming the ways
 * to trust the folder, and returns false.
 */
export function allowProjectConfig(projectDir: string, what: string): boolean {
  if (isProjectConfigTrusted(projectDir)) return true;
  const key = `${canonical(projectDir)}\u0000${what}`;
  if (!warned.has(key)) {
    warned.add(key);
    logger.warn(
      `Ignoring ${what} of the untrusted folder ${canonical(projectDir)}: it can run commands, or choose where the conversation goes. ` +
      `Run \`buddy trust\` in that folder (or set ${PROJECT_TRUST_ENV}=true) to enable it.`,
    );
  }
  return false;
}

/** Test helper: forget which warnings were already printed. */
export function resetProjectTrustWarnings(): void {
  warned.clear();
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(previewText(file));
  } catch {
    return undefined;
  }
}

function collectCommands(value: unknown, out: string[], depth = 0): void {
  if (depth > 6 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectCommands(item, out, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.command === 'string') {
    const args = Array.isArray(record.args) ? record.args.filter((a) => typeof a === 'string') : [];
    out.push([record.command, ...args].join(' '));
  }
  for (const [key, child] of Object.entries(record)) {
    if (key !== 'command' && key !== 'args') collectCommands(child, out, depth + 1);
  }
}

export const PROJECT_CONFIG = [
  'settings.json', 'settings.local.json', 'config.toml', 'channels.json', 'whatsapp-session', 'ssh-hosts.json',
  'mcp.json', 'mcp-profiles.json', 'workspace.json', 'mcp-servers.json', 'hooks.json', 'moltbot-hooks.json', 'extensions', 'plugins', 'self-improvement/authored-tools.json',
  'autonomy.json', 'security.json', 'approval-mode.json', 'permissions.json', 'feature-flags.json', 'strategies',
];

/**
 * What the folder's untrusted configuration would run or allow, one line per
 * item, for the trust question. Empty when there is nothing executable.
 */
export function describeProjectExecutableConfig(projectDir: string): string[] {
  const dir = path.join(projectDir, '.codebuddy');
  const lines = PROJECT_CONFIG.filter((name) => {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) return false;
    if (['plugins', 'extensions', 'strategies'].includes(name)) return !emptyProjectDirectory(projectDir, name);
    if (name === 'settings.json' || name === 'settings.local.json') {
      const value = readJson(file);
      if (value && typeof value === 'object' && !Array.isArray(value) && onlyVisualSettings(value)) return false;
    }
    return true;
  });
  if (fs.existsSync(path.join(projectDir, '.env'))) lines.push('.env');
  const hookCommands: string[] = [];
  collectCommands(readJson(path.join(dir, 'hooks.json')), hookCommands);
  for (const command of hookCommands) lines.push(`hook: ${command}`);

  const mcp = readJson(path.join(dir, 'mcp.json')) as Record<string, unknown> | undefined;
  const settings = readJson(path.join(dir, 'settings.json')) as Record<string, unknown> | undefined;
  for (const servers of [mcp?.mcpServers ?? mcp?.servers, settings?.mcpServers]) {
    if (!servers || typeof servers !== 'object') continue;
    for (const [name, config] of Object.entries(servers as Record<string, unknown>)) {
      const commands: string[] = [];
      collectCommands(config, commands);
      const enabled = (config as { enabled?: unknown })?.enabled !== false;
      lines.push(`MCP server ${name}${enabled ? '' : ' (disabled)'}: ${commands[0] ?? JSON.stringify(config)}`);
    }
  }
  const permissions = settings?.permissions as { allow?: unknown } | undefined;
  if (Array.isArray(permissions?.allow) && permissions.allow.length > 0) {
    lines.push(`permissions.allow: ${permissions.allow.join(', ')}`);
  }
  if (Array.isArray(settings?.trustedPlugins) && settings.trustedPlugins.length > 0) {
    lines.push(`trustedPlugins: ${(settings.trustedPlugins as unknown[]).join(', ')}`);
  }
  return lines;
}
