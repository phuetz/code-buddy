import { checkAutomaticNetwork } from '../providers/model-egress.js';
import { previewText } from '../security/project-file.js';
import { getStartupProviderModels } from '../config/provider-model-data.js';
import { safeGitCommand } from '../utils/git-safety.js';
import { execSync } from 'child_process';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { logger } from '../utils/logger.js';
import { getFreeSpaceInfo } from '../utils/disk-guard.js';
import { SERVER_CONFIG } from '../config/constants.js';
import { diagnoseServerExposure } from '../server/exposure-diagnostic.js';
import {
  detectNativeSandboxCapabilities,
  formatDoctorLine,
} from '../security/native-sandbox.js';
import { loadBetterSqlite3, getSqliteInstallGuidance } from '../database/optional-sqlite.js';
import type { UserSettings } from '../utils/settings-manager.js';
import { isSameProvider, savedOwner } from '../config/model-owner.js';
import { isSameDestination } from '../utils/base-url.js';
import {
  selectOllamaModel,
  type OllamaModelSelection,
} from './ollama-model-selection.js';
import { availableMemoryBytes } from '../wizard/local-model-ranking.js';
import { checkDomainPolicy } from './domain-policy-check.js';
import type { OllamaModelCandidate } from '../wizard/environment-detection.js';
import { isDeclaredProviderFallbackEnabled } from '../providers/provider-failover-policy.js';
import { formatProviderHealthLines, readProviderHealthSnapshot } from '../providers/provider-health.js';
import { isLoopbackHttpUrl } from '../security/ssrf-guard.js';
import { findRuntimeProvider } from '../providers/provider-catalog.js';

export interface FixResult {
  success: boolean;
  message: string;
  action: string;
}

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fixable?: boolean;
  fix?: () => Promise<FixResult>;
  /**
   * A genuinely optional capability (a tool you install only to use one
   * feature). When absent it must NOT inflate the warning count — a fresh
   * machine with only optional tools missing is healthy, and a health-check
   * that keys on the warning total should read it as such.
   */
  optional?: boolean;
}

export interface DoctorSummary {
  passed: number;
  /** Warnings that need attention — excludes absent optional capabilities. */
  warnings: number;
  errors: number;
  /** Optional capabilities not installed — informational, not a warning. */
  optionalNotInstalled: number;
}

/**
 * Aggregate checks into the summary. An optional capability that is absent
 * (status 'warn' + optional) is counted as informational, never as a warning,
 * so `doctor` on a fresh machine reports 0 warnings for missing optional tools.
 */
export function summarizeDoctorChecks(checks: DoctorCheck[]): DoctorSummary {
  let passed = 0;
  let warnings = 0;
  let errors = 0;
  let optionalNotInstalled = 0;
  for (const check of checks) {
    if (check.status === 'error') errors += 1;
    else if (check.status === 'ok') passed += 1;
    else if (check.optional) optionalNotInstalled += 1;
    else warnings += 1;
  }
  return { passed, warnings, errors, optionalNotInstalled };
}

function commandExists(cmd: string): boolean {
  try {
    const lookupCommand = process.platform === 'win32' ? `where ${cmd}` : `which ${cmd}`;
    execSync(lookupCommand, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** PATH lookup without a child process (used by `buddy triage`). */
export function commandExistsOnPath(cmd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const executable = (file: string) => {
    try {
      if (!statSync(file).isFile()) return false;
      accessSync(file, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (cmd.includes('/') || cmd.includes('\\')) return executable(cmd);
  const extensions = process.platform === 'win32'
    ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : [''];
  for (const dir of (env.PATH ?? env.Path ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    if (extensions.some((ext) => executable(join(dir, cmd + ext)))) return true;
  }
  return false;
}

type CommandLookup = (cmd: string) => boolean;

function getCommandAvailability(cmd: string, lookup: CommandLookup = commandExists): 'installed' | 'not found' {
  return lookup(cmd) ? 'installed' : 'not found';
}

export const MIN_SUPPORTED_NODE_VERSION = '22.23.4';

export interface NodeSecuritySeriesBaseline {
  readonly major: number;
  readonly minimumSafeVersion: string;
  readonly minimumSafeTuple: readonly [number, number, number];
  /** Day this version came out, and the advisory that asks for it. */
  readonly releasedAt: string;
  readonly advisoryUrl: string;
}

/**
 * Dated and sourced Node.js security release table (offline, no network required).
 * Each series has its own advisory: the JSON.parse flaw of December 2026 is only in 26.x.
 * To read again before each release: https://nodejs.org/en/blog/vulnerability
 */
export const NODE_SECURITY_RELEASE_TABLE = {
  minimumSupportedVersion: MIN_SUPPORTED_NODE_VERSION,
  minimumSupportedTuple: [22, 23, 4] as const,
  maintainedSeries: {
    22: {
      major: 22,
      minimumSafeVersion: '22.24.0',
      minimumSafeTuple: [22, 24, 0],
      releasedAt: '2026-12-07',
      advisoryUrl: 'https://nodejs.org/en/blog/vulnerability/december-2026-security-releases',
    },
    24: {
      major: 24,
      minimumSafeVersion: '24.24.0',
      minimumSafeTuple: [24, 24, 0],
      releasedAt: '2026-12-07',
      advisoryUrl: 'https://nodejs.org/en/blog/vulnerability/december-2026-security-releases',
    },
    26: {
      major: 26,
      minimumSafeVersion: '26.15.1',
      minimumSafeTuple: [26, 15, 1],
      releasedAt: '2026-12-17',
      advisoryUrl: 'https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability',
    },
  } as const satisfies Record<number, NodeSecuritySeriesBaseline>,
} as const;

function parseNodeSemver(rawVersion: string): [number, number, number] | null {
  const cleaned = rawVersion.trim().replace(/^v/i, '').split('-')[0] ?? '';
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isSemverBelow(
  current: readonly [number, number, number],
  target: readonly [number, number, number],
): boolean {
  if (current[0] !== target[0]) return current[0] < target[0];
  if (current[1] !== target[1]) return current[1] < target[1];
  return current[2] < target[2];
}

export function checkNodeVersion(rawVersion: string = process.version): DoctorCheck {
  const displayVersion = rawVersion.startsWith('v') ? rawVersion : `v${rawVersion}`;
  const parsed = parseNodeSemver(rawVersion);
  if (!parsed || parsed[0] < NODE_SECURITY_RELEASE_TABLE.minimumSupportedTuple[0]) {
    return {
      name: 'Node.js version',
      status: 'error',
      message: `${displayVersion} — Code Buddy requires Node.js >= ${MIN_SUPPORTED_NODE_VERSION} (CLI and Cowork; Node.js 18 and 20 are end-of-life)`,
    };
  }
  const [major] = parsed;
  const maintained = (
    NODE_SECURITY_RELEASE_TABLE.maintainedSeries as Record<number, NodeSecuritySeriesBaseline | undefined>
  )[major];
  if (maintained && isSemverBelow(parsed, maintained.minimumSafeTuple)) {
    return {
      name: 'Node.js version',
      status: 'warn',
      message:
        `${displayVersion} — Node.js ${major}.x is below security patch v${maintained.minimumSafeVersion} ` +
        `(Code Buddy minimum: >= ${MIN_SUPPORTED_NODE_VERSION}; Node.js security release ${maintained.releasedAt}: ${maintained.advisoryUrl})`,
    };
  }
  if (isSemverBelow(parsed, NODE_SECURITY_RELEASE_TABLE.minimumSupportedTuple)) {
    return {
      name: 'Node.js version',
      status: 'error',
      message: `${displayVersion} — Code Buddy requires Node.js >= ${MIN_SUPPORTED_NODE_VERSION}`,
    };
  }
  return {
    name: 'Node.js version',
    status: 'ok',
    message: `${displayVersion} (CLI and Cowork >= ${MIN_SUPPORTED_NODE_VERSION} OK)`,
  };
}

// The SQLite layer (memory/sessions/cache/analytics) is a native module. On a
// platform without a matching prebuilt binary, `npm install` may have failed to
// build it — surface that here clearly instead of crashing a DB feature later.
async function checkNativeSqlite(): Promise<DoctorCheck> {
  try {
    const DatabaseConstructor = await loadBetterSqlite3();
    const probe = new DatabaseConstructor(':memory:');
    probe.close();
    return { name: 'SQLite (better-sqlite3)', status: 'ok', message: 'native module available' };
  } catch {
    return {
      name: 'SQLite (better-sqlite3)',
      status: 'warn',
      message:
        'native module unavailable — sessions remain persisted as JSON files, but DB-backed memory, cache, and indexed search are disabled. ' +
        getSqliteInstallGuidance(),
    };
  }
}

function checkDependencies(lookup: CommandLookup = commandExists): DoctorCheck[] {
  const checks: DoctorCheck[] = [];

  // Optionality is INTRINSIC to the tool, never derived from whether it is
  // installed: deriving `optional: !installed` would silently reclassify ANY
  // absent tool added here as informational — reintroducing, through the side
  // door, the exact defect this flag fixes. A genuinely required tool added to
  // this list must carry `optional: false` so its absence still counts.
  const externalTools: Array<{
    cmd: string;
    label: string;
    level: 'error' | 'warn';
    optional: boolean;
    missingMessage: string;
  }> = [
    {
      cmd: 'rg',
      label: 'ripgrep (rg)',
      level: 'warn',
      optional: true,
      missingMessage: 'not found — optional; install ripgrep for faster file search',
    },
    {
      cmd: 'sox',
      label: 'sox (voice input)',
      level: 'warn',
      optional: true,
      missingMessage: 'not found — optional; install SoX only to use voice input',
    },
    {
      cmd: 'rtk',
      label: 'RTK (token compressor)',
      level: 'warn',
      optional: true,
      missingMessage: 'not found — optional; install RTK only to use token compression',
    },
    {
      cmd: 'icm',
      label: 'ICM (infinite context memory)',
      level: 'warn',
      optional: true,
      missingMessage: 'not found — optional; install ICM only to use infinite-context memory',
    },
    {
      cmd: 'ffmpeg',
      label: 'ffmpeg',
      level: 'warn',
      optional: true,
      missingMessage: 'not found — optional; install ffmpeg for film, video stitch, and screen capture',
    },
    {
      cmd: process.env.CODEBUDDY_PIPER_BIN || 'piper',
      label: 'Piper TTS',
      level: 'warn',
      optional: true,
      missingMessage: 'not found — optional; install Piper for offline narration (`buddy film` / local TTS)',
    },
  ];

  for (const dep of externalTools) {
    const installed = getCommandAvailability(dep.cmd, lookup) === 'installed';
    checks.push({
      name: dep.label,
      status: installed ? 'ok' : dep.level,
      message: installed ? 'installed' : dep.missingMessage,
      optional: dep.optional,
    });
  }

  const audioPlayers = ['ffplay', 'aplay', 'mpv'];
  const found = audioPlayers.filter(cmd => lookup(cmd));
  checks.push({
    name: 'Audio playback',
    optional: true,
    status: found.length > 0 ? 'ok' : 'warn',
    message: found.length > 0 ? `available: ${found.join(', ')}` : 'no player found (install ffplay, aplay, or mpv)',
  });

  return checks;
}

function checkApiKeys(): DoctorCheck[] {
  const providers = [
    { label: 'GROK_API_KEY / XAI_API_KEY', variables: ['GROK_API_KEY', 'XAI_API_KEY'] },
    { label: 'OPENAI_API_KEY', variables: ['OPENAI_API_KEY'] },
    { label: 'ANTHROPIC_API_KEY', variables: ['ANTHROPIC_API_KEY'] },
    { label: 'GEMINI_API_KEY / GOOGLE_API_KEY', variables: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] },
  ];
  return providers.map(provider => {
    const configuredVariable = provider.variables.find(variable => process.env[variable]);
    return {
      name: `API key: ${provider.label}`,
      status: 'ok' as const,
      message: configuredVariable
        ? `set (${configuredVariable})`
        : 'not set (optional; use provider login, a local model, or set this provider key)',
    };
  });
}

/**
 * ChatGPT Codex OAuth credentials check (Phase d.23). `warn` when no
 * credentials present (user might be using API keys instead — non-fatal).
 * `error` only when the file is corrupt or refresh fails.
 */
async function checkChatGptOAuth(offline = false): Promise<DoctorCheck> {
  try {
    const { hasCodexCredentials, getChatGptAuth, getCodexAuthFilePath } = await import(
      '../providers/codex-oauth.js'
    );
    if (!hasCodexCredentials()) {
      return {
        name: 'ChatGPT OAuth',
        status: 'warn',
        optional: true,
        message: `not signed in (run \`buddy login\` to use your ChatGPT subscription) — file: ${getCodexAuthFilePath()}`,
      };
    }
    if (offline) {
      // getChatGptAuth() may refresh (network + token rotation): never offline.
      return {
        name: 'ChatGPT OAuth',
        status: 'ok',
        message: 'credential file present (token refresh and model discovery skipped: --offline)',
      };
    }
    const auth = await getChatGptAuth();
    if (!auth) {
      return {
        name: 'ChatGPT OAuth',
        status: 'error',
        message: 'credential file present but unreadable — try `buddy logout chatgpt` then `buddy login`',
      };
    }
    const {
      CHATGPT_OAUTH_DEFAULT_MODEL,
      CHATGPT_OAUTH_SAFE_FALLBACK_MODEL,
      discoverChatGptModels,
      selectChatGptOAuthModel,
    } = await import('../providers/chatgpt-models.js');
    const catalog = await discoverChatGptModels(auth);
    const selectedModel = selectChatGptOAuthModel(CHATGPT_OAUTH_DEFAULT_MODEL, catalog);
    const parts: string[] = [];
    if (auth.email) parts.push(auth.email);
    if (auth.plan_type) parts.push(`Plan: ${auth.plan_type}`);
    if (auth.is_fedramp) parts.push('FedRAMP');
    parts.push(`Model: ${selectedModel}`);
    if (!catalog) parts.push(`discovery unavailable; safe fallback: ${CHATGPT_OAUTH_SAFE_FALLBACK_MODEL}`);
    return {
      name: 'ChatGPT OAuth',
      status: catalog ? 'ok' : 'warn',
      message: parts.length > 0 ? parts.join(' · ') : 'signed in',
    };
  } catch (err) {
    return {
      name: 'ChatGPT OAuth',
      status: 'error',
      message: `check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function checkConfigFiles(cwd: string): DoctorCheck[] {
  const checks: DoctorCheck[] = [];

  const codeBuddyDir = join(cwd, '.codebuddy');
  const dirExists = existsSync(codeBuddyDir);
  checks.push({
    name: '.codebuddy directory',
    optional: true,
    status: dirExists ? 'ok' : 'warn',
    message: dirExists ? 'exists' : 'not found',
    fixable: !dirExists,
    fix: !dirExists ? async () => fixMissingCodebuddyDir(cwd) : undefined,
  });

  const configFile = join(cwd, '.codebuddy', 'config.json');
  checks.push({
    name: '.codebuddy/config.json (legacy)',
    status: 'ok',
    message: existsSync(configFile)
      ? 'exists'
      : 'not present (optional; current configuration uses settings.json or config.toml profiles)',
  });

  // Check settings.json for corruption
  const settingsFile = join(cwd, '.codebuddy', 'settings.json');
  if (existsSync(settingsFile)) {
    const settingsCorrupt = isJsonCorrupted(settingsFile);
    checks.push({
      name: 'settings.json',
      status: settingsCorrupt ? 'error' : 'ok',
      message: settingsCorrupt ? 'corrupted (invalid JSON)' : 'valid',
      fixable: settingsCorrupt,
      fix: settingsCorrupt ? async () => fixCorruptedSettings(cwd) : undefined,
    });
  }

  // Check for config schema migration (missing required sections)
  if (existsSync(settingsFile) && !isJsonCorrupted(settingsFile)) {
    const needsMigration = checkSettingsMigration(settingsFile);
    if (needsMigration) {
      checks.push({
        name: 'settings.json schema',
        status: 'warn',
        message: 'uses legacy maxToolRounds field (migrate to maxRounds)',
        fixable: true,
        fix: async () => fixSettingsMigration(settingsFile),
      });
    }
  }

  const homeSettings = join(homedir(), '.codebuddy', 'settings.json');
  if (homeSettings !== settingsFile && existsSync(homeSettings)) {
    const invalid = isJsonCorrupted(homeSettings);
    checks.push({
      name: '~/.codebuddy/settings.json',
      status: invalid ? 'error' : 'ok',
      message: invalid ? 'corrupted (invalid JSON object); repair this user settings file before continuing' : 'valid',
      // An offline diagnostic must never replace the user's settings or secrets.
      fixable: false,
    });
  }

  return checks;
}

function checkStaleLockFiles(cwd: string): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const staleLockFiles = findStaleLockFiles(cwd);

  if (staleLockFiles.length > 0) {
    checks.push({
      name: 'Stale lock files',
      status: 'warn',
      message: `${staleLockFiles.length} stale lock file(s) found (>1h old)`,
      fixable: true,
      fix: async () => fixStaleLockFiles(staleLockFiles),
    });
  } else {
    checks.push({
      name: 'Stale lock files',
      status: 'ok',
      message: 'none found',
    });
  }

  return checks;
}

export function checkTtsProviders(lookup: CommandLookup = commandExists): DoctorCheck[] {
  const pocketLauncher = ['pocket-tts', 'uvx'].find((command) => lookup(command));
  const available: string[] = [];
  if (pocketLauncher) available.push(`Pocket TTS (via ${pocketLauncher})`);
  if (process.env.ELEVENLABS_API_KEY?.trim()) {
    available.push('ElevenLabs (ELEVENLABS_API_KEY)');
  }

  return [{
    name: 'TTS providers',
    optional: true,
    status: available.length > 0 ? 'ok' : 'warn',
    message: available.length > 0
      ? `available: ${available.join(', ')}`
      : 'none found — use `buddy speak --engine pocket` with Pocket TTS (pip install pocket-tts), or configure ElevenLabs with ELEVENLABS_API_KEY',
  }];
}

function checkDiskSpace(cwd: string): DoctorCheck {
  // Single source of truth (disk-guard). Uses bavail — free space actually
  // available to a non-root process — rather than bfree.
  const info = getFreeSpaceInfo(cwd);
  if (info === null) {
    return { name: 'Disk space', status: 'warn', message: 'unable to check' };
  }
  const freeGB = info.freeBytes / (1024 ** 3);
  if (freeGB < 1) {
    return { name: 'Disk space', status: 'warn', message: `${freeGB.toFixed(2)} GB free (< 1 GB)` };
  }
  return { name: 'Disk space', status: 'ok', message: `${freeGB.toFixed(1)} GB free` };
}

export function checkProfilePermissions(): DoctorCheck {
  const dir = join(homedir(), '.codebuddy');
  if (!existsSync(dir)) {
    return {
      name: 'Profile permissions',
      status: 'ok',
      message: `${dir} not created yet (will be created 0700 on first save)`,
    };
  }
  try {
    accessSync(dir, fsConstants.W_OK);
  } catch {
    return {
      name: 'Profile permissions',
      status: 'error',
      message: `${dir} is not writable`,
    };
  }
  // Windows mode bits do not describe ACLs; keep the real writability check above.
  if (process.platform === 'win32') {
    return { name: 'Profile permissions', status: 'ok', message: `${dir} writable` };
  }
  let mode = 0;
  try {
    mode = statSync(dir).mode & 0o777;
  } catch {
    return {
      name: 'Profile permissions',
      status: 'ok',
      message: `${dir} writable`,
    };
  }
  if ((mode & 0o002) !== 0) {
    return {
      name: 'Profile permissions',
      status: 'warn',
      message: `${dir} is world-writable (mode ${mode.toString(8)}) — chmod 700 recommended`,
      fixable: true,
      fix: async () => {
        try {
          chmodSync(dir, 0o700);
          return {
            success: true,
            message: `Restricted ${dir} to mode 700`,
            action: 'chmod-profile',
          };
        } catch (err) {
          return {
            success: false,
            message: `Failed to chmod ${dir}: ${err instanceof Error ? err.message : String(err)}`,
            action: 'chmod-profile',
          };
        }
      },
    };
  }
  return {
    name: 'Profile permissions',
    status: 'ok',
    message: `${dir} writable (mode ${mode.toString(8)})`,
  };
}

function checkNativeSandbox(noSubprocess = false): DoctorCheck {
  if (noSubprocess) {
    return { name: 'Native sandbox (kernel)', status: 'ok', message: 'not probed (no child process in this mode); run `buddy doctor` to probe bwrap/Landlock', optional: true };
  }
  const caps = detectNativeSandboxCapabilities();
  return {
    name: 'Native sandbox (kernel)',
    status: caps.recommended === 'none' ? 'warn' : 'ok',
    message: formatDoctorLine(caps),
    optional: true,
  };
}

function insideGitWorkTree(cwd: string): boolean {
  let dir = cwd;
  for (;;) {
    if (existsSync(join(dir, '.git'))) return true;
    const parent = join(dir, '..');
    if (parent === dir) return false;
    dir = parent;
  }
}

function checkGit(cwd: string, noSubprocess = false): DoctorCheck {
  if (!(noSubprocess ? commandExistsOnPath('git') : commandExists('git'))) {
    return { name: 'Git', status: 'error', message: 'git not found' };
  }
  if (noSubprocess) {
    return insideGitWorkTree(cwd)
      ? { name: 'Git', status: 'ok', message: 'installed, inside a git repo (.git found)' }
      : { name: 'Git', status: 'warn', optional: true, message: 'installed, but not inside a git repo (no .git found)' };
  }
  try {
    execSync(safeGitCommand('git rev-parse --is-inside-work-tree'), { cwd, stdio: 'ignore' });
    return { name: 'Git', status: 'ok', message: 'installed, inside a git repo' };
  } catch {
    return { name: 'Git', status: 'warn', optional: true, message: 'installed, but not inside a git repo' };
  }
}

/**
 * Check the server configuration derived from environment/defaults. Explicit
 * CLI flags are diagnosed again from the effective config when the server
 * starts, so Fleet/A2A launches remain supported and observable.
 */
export function checkServerExposureEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): DoctorCheck {
  const host = env.HOST || SERVER_CONFIG.DEFAULT_HOST;
  const authEnabled = env.NODE_ENV === 'production' ? true : env.AUTH_ENABLED !== 'false';
  const diagnostic = diagnoseServerExposure({ host, authEnabled });

  return {
    name: 'Server network exposure',
    status: diagnostic.unsafe ? 'warn' : 'ok',
    message: diagnostic.message,
  };
}

// ============================================================================
// Fix helpers
// ============================================================================

const DEFAULT_SETTINGS = {
  maxRounds: 30,
  autonomyLevel: 'confirm',
  enableRAG: true,
  parallelTools: true,
  temperature: 0.7,
  enableCheckpoints: true,
  enableTelemetry: false,
};

function isJsonCorrupted(filePath: string): boolean {
  try {
    const content = previewText(filePath);
    const value: unknown = JSON.parse(content);
    return value === null || typeof value !== 'object' || Array.isArray(value);
  } catch {
    return true;
  }
}

function checkSettingsMigration(filePath: string): boolean {
  try {
    const content = previewText(filePath);
    const parsed = JSON.parse(content);
    return 'maxToolRounds' in parsed && !('maxRounds' in parsed);
  } catch {
    return false;
  }
}

function findStaleLockFiles(cwd: string): string[] {
  const staleFiles: string[] = [];
  const oneHourAgo = Date.now() - 60 * 60 * 1000;

  // Check common lock file locations
  const lockLocations = [
    join(cwd, '.codebuddy'),
    join(cwd, '.codebuddy', 'daemon'),
    join(cwd, '.codebuddy', 'sessions'),
  ];

  for (const dir of lockLocations) {
    if (!existsSync(dir)) continue;
    try {
      const entries = readdirSync(dir);
      for (const entry of entries) {
        if (entry.endsWith('.lock') || entry.endsWith('.pid')) {
          const fullPath = join(dir, entry);
          try {
            const stat = statSync(fullPath);
            if (stat.mtimeMs < oneHourAgo) {
              staleFiles.push(fullPath);
            }
          } catch {
            // Skip files we can't stat
          }
        }
      }
    } catch {
      // Skip directories we can't read
    }
  }

  return staleFiles;
}

// ============================================================================
// Fix functions
// ============================================================================

async function fixMissingCodebuddyDir(cwd: string): Promise<FixResult> {
  const codeBuddyDir = join(cwd, '.codebuddy');
  try {
    mkdirSync(codeBuddyDir, { recursive: true });
    logger.info(`Created .codebuddy directory at ${codeBuddyDir}`);
    return {
      success: true,
      message: `Created .codebuddy directory at ${codeBuddyDir}`,
      action: 'create-codebuddy-dir',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message: `Failed to create .codebuddy directory: ${msg}`,
      action: 'create-codebuddy-dir',
    };
  }
}

async function fixCorruptedSettings(cwd: string): Promise<FixResult> {
  const settingsFile = join(cwd, '.codebuddy', 'settings.json');
  try {
    // Ensure directory exists
    const dir = join(cwd, '.codebuddy');
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(settingsFile, JSON.stringify(DEFAULT_SETTINGS, null, 2));
    logger.info(`Recreated settings.json with defaults at ${settingsFile}`);
    return {
      success: true,
      message: `Recreated settings.json with defaults`,
      action: 'recreate-settings',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message: `Failed to recreate settings.json: ${msg}`,
      action: 'recreate-settings',
    };
  }
}

async function fixSettingsMigration(filePath: string): Promise<FixResult> {
  try {
    const content = previewText(filePath);
    const parsed = JSON.parse(content);
    const merged = { ...parsed };
    if ('maxToolRounds' in merged && !('maxRounds' in merged)) {
      merged.maxRounds = merged.maxToolRounds;
      delete merged.maxToolRounds;
    }
    writeFileSync(filePath, JSON.stringify(merged, null, 2));
    logger.info(`Migrated settings.json schema at ${filePath}`);
    return {
      success: true,
      message: 'Migrated maxToolRounds to maxRounds in settings.json',
      action: 'migrate-settings-schema',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message: `Failed to migrate settings.json: ${msg}`,
      action: 'migrate-settings-schema',
    };
  }
}

async function fixStaleLockFiles(lockFiles: string[]): Promise<FixResult> {
  const deleted: string[] = [];
  const errors: string[] = [];

  for (const file of lockFiles) {
    try {
      unlinkSync(file);
      deleted.push(file);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${file}: ${msg}`);
    }
  }

  if (errors.length > 0) {
    return {
      success: false,
      message: `Deleted ${deleted.length}/${lockFiles.length} lock files. Errors: ${errors.join('; ')}`,
      action: 'delete-stale-locks',
    };
  }

  logger.info(`Deleted ${deleted.length} stale lock file(s)`);
  return {
    success: true,
    message: `Deleted ${deleted.length} stale lock file(s)`,
    action: 'delete-stale-locks',
  };
}

// ============================================================================
// Provider readiness — the ONE thing a newcomer needs answered
// ============================================================================

export type OllamaSelectionSettings = Pick<UserSettings, 'model' | 'defaultModel' | 'provider' | 'providerModels' | 'baseURL'>;

/** Another provider or address is saved: Ollama then only answers a terminal that names it. */
function hasOtherProvider(settings: OllamaSelectionSettings | undefined): boolean {
  const owner = savedOwner(settings);
  return Boolean(owner) && !isSameProvider(owner, 'ollama');
}

/** The model kept for Ollama: next to another provider, or before any is saved. */
function keptOllamaModel(settings: OllamaSelectionSettings | undefined): string | undefined {
  return savedOwner(settings) && !hasOtherProvider(settings) ? undefined : settings?.providerModels?.ollama;
}

function ollamaSelection(settings: OllamaSelectionSettings): OllamaSelectionSettings {
  const kept = keptOllamaModel(settings);
  if (kept) return { model: kept, defaultModel: kept };
  return hasOtherProvider(settings) ? {} : settings;
}

function ollamaSelectionProblems(models: readonly string[], settings: OllamaSelectionSettings | undefined): string {
  const kept = keptOllamaModel(settings);
  if (!kept && hasOtherProvider(settings)) return `no Ollama model is chosen next to the saved provider "${settings?.provider ?? settings?.baseURL}"`;
  const fields = kept ? { 'providerModels.ollama': kept } : { model: settings?.model, defaultModel: settings?.defaultModel };
  return Object.entries(fields).flatMap(([field, value]) => {
    const saved = value?.trim();
    if (!saved) return [`settings field "${field}" is missing`];
    if (advertisedModel(models, saved)) return [];
    return [`settings field "${field}" points to ${saved}, which Ollama does not advertise`];
  }).join('; ');
}

export { selectOllamaModel } from './ollama-model-selection.js';
export type { OllamaModelSelection } from './ollama-model-selection.js';
export type { OllamaModelCandidate } from '../wizard/environment-detection.js';

function advertisedModel(models: readonly string[], requested: string | undefined): string | undefined {
  const normalized = requested?.trim().toLowerCase();
  if (!normalized) return undefined;
  return models.find((model) => model.trim().toLowerCase() === normalized);
}

/** Pick a model that Ollama actually advertised, preserving its tag spelling. */
export function resolveOllamaModel(
  models: readonly string[],
  settings: OllamaSelectionSettings = {},
): string | undefined {
  settings = ollamaSelection(settings);
  return (
    advertisedModel(models, settings.model) ??
    advertisedModel(models, settings.defaultModel) ??
    models.find((model) => model.trim())
  );
}

/** Both persisted model fields must point at a model currently served by Ollama. */
export function isOllamaSelectionCurrent(
  models: readonly string[],
  settings: OllamaSelectionSettings = {},
): boolean {
  settings = ollamaSelection(settings);
  return Boolean(
    advertisedModel(models, settings.model) && advertisedModel(models, settings.defaultModel),
  );
}

/**
 * Answer "can `buddy` actually talk to a model on the next run?" — the single
 * most important diagnostic for someone who just installed. It distinguishes
 * "a brain is reachable" (a live Ollama on localhost) from "buddy is pointed at
 * it" (env var / onboarded settings / OAuth / API key), because a running
 * Ollama that was never selected still dead-ends the first chat.
 */
async function checkProviderReadiness(offline = false): Promise<DoctorCheck> {
  const { detectEnvironment } = await import('../wizard/environment-detection.js');
  const snap = await detectEnvironment({ offline });

  const oauthOrKey = snap.capabilities.some(
    (c) => c.available && (c.kind === 'oauth' || c.kind === 'api-key'),
  );
  const ollama = snap.capabilities.find((c) => c.id === 'ollama');
  const ollamaModels = ollama?.models?.length ?? 0;

  let userSettings: (UserSettings & OllamaSelectionSettings) | undefined;
  try {
    const { getSettingsManager } = await import('../utils/settings-manager.js');
    userSettings = getSettingsManager().readUserSettingsIfPresent({ preserveMissingModelFields: true });
  } catch {
    /* settings unreadable — treat as not onboarded */
  }
  const requested = findRuntimeProvider(process.env.CODEBUDDY_PROVIDER)?.id;
  const forcedLocal = requested === 'ollama' || requested === 'lmstudio';
  const p = forcedLocal ? requested : findRuntimeProvider(userSettings?.provider)?.id;
  const onboardedLocal = p === 'ollama' || p === 'lmstudio';
  const ollamaHost = process.env.OLLAMA_HOST || process.env.OLLAMA_BASE_URL;
  const envLocal = Boolean(ollamaHost || process.env.LMSTUDIO_HOST);
  // OLLAMA_HOST alone is not a saved model selection. Treating the grok
  // defaultModel that loadUserSettings() used to invent as "the user's
  // Ollama tag" made doctor lie on a virgin profile.
  const preferred = ollamaSelection(userSettings ?? {});
  const liveOllamaSelection: OllamaModelSelection | undefined = ollama?.available && ollama.baseURL
    ? selectOllamaModel(
      ollama.modelDetails ?? (ollama.models ?? []).map((name): OllamaModelCandidate => ({ name })),
      availableMemoryBytes(),
      { remote: !isLoopbackHttpUrl(ollama.baseURL), preferred: [preferred.model, preferred.defaultModel] },
    )
    : undefined;

  // A subscription or API key that is available wins over a local Ollama the
  // user never selected: only an explicit local choice (saved provider or
  // OLLAMA_HOST/LMSTUDIO_HOST) makes a stale Ollama selection worth fixing.
  const usesLmStudio = p === 'lmstudio'
    || (!onboardedLocal && Boolean(process.env.LMSTUDIO_HOST) && !ollamaHost);

  const otherProviderConfigured = oauthOrKey && !onboardedLocal && !envLocal;
  // `--fix` never leaves a provider the user saved: only `buddy provider use` does.
  const keepsOther = hasOtherProvider(userSettings) && !envLocal && !forcedLocal;
  // `buddy --setup` saves an address with its key and its model, without a provider:
  // it is the next connection, and `--fix` would replace all three.
  if (!oauthOrKey && !userSettings?.provider && !envLocal && !forcedLocal) {
    const { readSavedKey } = await import('../config/saved-key.js');
    const { apiKey, baseURL, keyBaseURL } = readSavedKey();
    if (apiKey && keyBaseURL) {
      return isSameDestination(baseURL, keyBaseURL)
        ? { name: 'AI provider ready', status: 'ok', message: `a key is saved for ${keyBaseURL}` }
        : { name: 'AI provider ready', status: 'warn', message: `the saved key is the one of ${keyBaseURL}, not of the saved address ${baseURL}: it is not sent there. Run \`buddy --setup\` to give the key of this address` };
    }
  }

  const advertisedOllamaModels = ollama?.models ?? [];
  const running = `Ollama is running (${ollamaModels} model${ollamaModels === 1 ? '' : 's'})`;
  if (!usesLmStudio && !otherProviderConfigured && ollama?.available && ollamaModels > 0 && ollama.baseURL && !isOllamaSelectionCurrent(advertisedOllamaModels, userSettings)) {
    if (keepsOther) return otherProviderNotReady(running, userSettings?.provider ?? userSettings?.baseURL);
    const context = `${running} but ${ollamaSelectionProblems(advertisedOllamaModels, userSettings)}`;
    const selection = liveOllamaSelection;
    if (!selection?.model) {
      const reason = selection?.reason ?? 'no model-selection data was returned by Ollama';
      return {
        name: 'AI provider ready',
        status: 'warn',
        message: `${context} — no suitable model was selected (${reason}); --fix made no changes`,
      };
    }
    return {
      name: 'AI provider ready',
      status: 'warn',
      message: `${context} — --fix to select ${selection.model} ($0; ${selection.reason})`,
      fixable: true,
      fix: async () => fixSelectRunningOllama(ollama.baseURL!, selection.model!, selection.reason),
    };
  }

  // The local runtime the user chose decides which model list proves it is
  // usable: an LM Studio selection is served by LM Studio, never by Ollama.
  const lmstudio = snap.capabilities.find((c) => c.id === 'lmstudio');
  const lmstudioModels = lmstudio?.available ? (lmstudio.models?.length ?? 0) : 0;
  const localModels = usesLmStudio ? lmstudioModels : ollamaModels;
  const localSelected = envLocal || onboardedLocal;
  const localName = usesLmStudio ? 'lmstudio' : 'ollama';
  const runtime = usesLmStudio ? lmstudio : ollama;
  const configured = (oauthOrKey && !forcedLocal) || (localSelected && localModels > 0);

  if (offline && !configured && localSelected) {
    return {
      name: 'AI provider ready',
      status: 'warn',
      message: `local ${localName} configured but not probed (--offline); run \`buddy doctor\` without --offline to verify it`,
    };
  }

  if (configured) {
    const rec = snap.recommended;
    return {
      name: 'AI provider ready',
      status: 'ok',
      message: rec ? `${rec.label} — ${rec.detail}` : 'a provider is configured',
    };
  }

  if (localSelected && !runtime?.available) {
    return {
      name: 'AI provider ready',
      status: 'warn',
      message: runtime?.models?.length === 0
        ? `local ${localName} configured and reachable but no model loaded`
        : `local ${localName} configured but unreachable — check the server and its address`,
    };
  }

  if (ollama?.available && ollama.baseURL) {
    const baseURL = ollama.baseURL;
    if (keepsOther) return otherProviderNotReady(running, userSettings?.provider ?? userSettings?.baseURL);
    return {
      name: 'AI provider ready',
      status: 'warn',
      message: `Ollama is running but has no model — run \`buddy onboard\`, or --fix to pull ${DOCTOR_PULL_MODEL} ($0, can call tools)`,
      fixable: true,
      fix: async () => fixPullAndSelectOllama(baseURL),
    };
  }

  return {
    name: 'AI provider ready',
    status: 'warn',
    message: 'no provider configured — run `buddy onboard` (guided) or `buddy login` (ChatGPT subscription, $0)',
  };
}

/** The user chose another provider: say what is missing and how to switch, change nothing. */
function otherProviderNotReady(ollama: string, provider: string | undefined): DoctorCheck {
  return {
    name: 'AI provider ready',
    status: 'warn',
    message: `no key, login or server of the saved provider "${provider}" was detected; it stays selected. ${ollama}: \`buddy provider use ollama\` switches to it`,
  };
}

/** Point buddy at an already-running Ollama by writing user-settings (no download). */
async function fixSelectRunningOllama(baseURL: string, model: string, reason?: string): Promise<FixResult> {
  try {
    const { chosenConnection, saveProvider } = await import('../config/saved-key.js');
    const { getSettingsManager } = await import('../utils/settings-manager.js');
    const settings = getSettingsManager();
    const saved = settings.readUserSettingsIfPresent({ preserveMissingModelFields: true });
    const kept = { providerModels: { ...saved?.providerModels, ollama: model } };
    // Named by this terminal only: what is saved for the next one stays, provider or not.
    const isNamedHere = Boolean(process.env.OLLAMA_HOST || process.env.OLLAMA_BASE_URL)
      || findRuntimeProvider(process.env.CODEBUDDY_PROVIDER)?.id === 'ollama';
    const connection = chosenConnection();
    const isOther = connection !== undefined && !isSameProvider(connection, 'ollama');
    const isUnnamed = !connection && Boolean(saved?.model || saved?.providerModels?.ollama);
    if (isOther || (isUnnamed && isNamedHere)) settings.saveUserSettings(kept);
    else saveProvider({ provider: 'ollama', baseURL, model, defaultModel: model, ...(saved?.providerModels?.ollama ? kept : {}) });
    return {
      success: true,
      message: `Selected local Ollama model ${model}: ${reason ?? 'selected from the installed model list'} (written to user-settings.json) — try: buddy try`,
      action: 'select-running-ollama',
    };
  } catch (err) {
    return {
      success: false,
      message: `Failed to write provider selection: ${err instanceof Error ? err.message : String(err)}`,
      action: 'select-running-ollama',
    };
  }
}

/**
 * Model pulled by `buddy doctor --fix` when Ollama has none. It must call
 * tools: the qwen2.5 family under 14B is chat-only in model-tools.ts, so
 * `buddy try` could never go green with it.
 */
export const DOCTOR_PULL_MODEL = getStartupProviderModels().ollama.defaultModel;

/** Pull a small tool-capable model with Ollama, then select it. */
async function fixPullAndSelectOllama(baseURL: string): Promise<FixResult> {
  const model = DOCTOR_PULL_MODEL;
  try {
    checkAutomaticNetwork('Ollama model download');
    execSync(`ollama pull ${model}`, { stdio: 'inherit' });
  } catch (err) {
    return {
      success: false,
      message: `Failed to pull ${model}: ${err instanceof Error ? err.message : String(err)}. Install Ollama from https://ollama.com`,
      action: 'pull-ollama-model',
    };
  }
  return fixSelectRunningOllama(baseURL, model);
}

// ============================================================================
// Public API
// ============================================================================

function checkProviderFailoverHealth(): DoctorCheck {
  if (!isDeclaredProviderFallbackEnabled()) {
    return {
      name: 'Provider failover',
      status: 'ok',
      message: 'CODEBUDDY_PROVIDER_FALLBACK off (no automatic switch)',
      optional: true,
    };
  }
  const snapshot = readProviderHealthSnapshot();
  const down = Object.keys(snapshot.providers);
  const lines = formatProviderHealthLines();
  if (down.length === 0) {
    return {
      name: 'Provider failover',
      status: 'ok',
      message: 'enabled; no provider currently benched',
    };
  }
  return {
    name: 'Provider failover',
    status: 'warn',
    message: lines.slice(1).join('; ') || `${down.length} provider(s) benched`,
  };
}

export interface DoctorRunOptions {
  /** Skip every network call: live key validation, OAuth refresh/discovery, local runtime probes. */
  offline?: boolean;
  /** Never start a child process: PATH/.git filesystem lookups, sandbox probe skipped (`buddy triage`). */
  noSubprocess?: boolean;
}

export async function runDoctorChecks(cwd?: string, options: DoctorRunOptions = {}): Promise<DoctorCheck[]> {
  const dir = cwd ?? process.cwd();
  const offline = options.offline === true;
  const noSubprocess = options.noSubprocess === true;
  const lookup: CommandLookup = noSubprocess ? (cmd) => commandExistsOnPath(cmd) : commandExists;
  const { checkLlmKeysLive } = await import('./llm-key-check.js');
  let userConfigCheck: DoctorCheck;
  try {
    const { checkUserConfigRecovery } = await import('./config-recovery.js');
    userConfigCheck = checkUserConfigRecovery();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    userConfigCheck = {
      name: 'User config file',
      status: 'warn',
      message: `check skipped: ${message}`,
    };
  }
  return [
    await checkProviderReadiness(offline),
    checkNodeVersion(),
    await checkNativeSqlite(),
    ...checkDependencies(lookup),
    ...checkApiKeys(),
    // Validation LIVE des clés configurées (endpoint /models, 0 token) :
    // distingue clé invalide (401/403 → error) de quota épuisé (429 → warn).
    ...(offline ? [] : await checkLlmKeysLive()),
    await checkChatGptOAuth(offline),
    ...checkConfigFiles(dir),
    userConfigCheck,
    // Accidents de collage dans .env (commande shell, guillemets, doublons) —
    // détectés sans jamais afficher les valeurs. src/doctor/env-sanity.ts.
    ...(await import('./env-sanity.js')).checkEnvSanity(dir),
    ...checkStaleLockFiles(dir),
    ...checkTtsProviders(lookup),
    checkServerExposureEnvironment(),
    checkProfilePermissions(),
    checkDiskSpace(dir),
    checkGit(dir, noSubprocess),
    checkNativeSandbox(noSubprocess),
    checkProviderFailoverHealth(),
    checkDomainPolicy(),
  ];
}

export async function runFixes(checks: DoctorCheck[]): Promise<FixResult[]> {
  const results: FixResult[] = [];
  for (const check of checks) {
    if (check.fixable && check.fix) {
      try {
        const result = await check.fix();
        results.push(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push({
          success: false,
          message: `Unexpected error fixing "${check.name}": ${msg}`,
          action: 'unknown',
        });
      }
    }
  }
  return results;
}
