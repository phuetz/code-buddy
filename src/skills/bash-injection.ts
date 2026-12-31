import { importedHostRefusal } from '../security/imported-skill-host.js';
/**
 * Skill Bash Injection (CC11)
 *
 * Parses !`command` syntax in skill templates and replaces with command stdout.
 * Used for dynamic skill content that depends on environment state.
 *
 * Security: only shipped or explicitly approved source files may execute.
 * Bubblewrap isolates the host PID namespace when available; environment
 * filtering and command validation are additional hygiene, not confinement.
 */

import { execFileSync } from 'child_process';
import { realpathSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';
import { ShellEnvPolicy } from '../security/shell-env-policy.js';
import { validateCommand } from '../tools/bash/command-validator.js';
import { getTrustFolderManager } from '../security/trust-folders.js';
import { confineSpawn, detectNativeSandboxCapabilities, isNativeSandboxEnabled } from '../security/native-sandbox.js';

/** Regex to match !`command` bash injection syntax */
const BASH_INJECTION_REGEX = /!`([^`]+)`/g;

/** Maximum command execution time (ms) */
const BASH_INJECTION_TIMEOUT = 10_000;

/** Maximum output size per command (chars) */
const MAX_OUTPUT_SIZE = 4_000;

// Resolve relative to the installed module, never to cwd or a configurable
// "bundled" tier: a workspace may supply its own directory with that name.
const SHIPPED_SKILLS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bundled');
const warnedSources = new Set<string>();

function isTrustedSource(sourcePath?: string): boolean {
  if (!sourcePath) return false;
  try {
    const source = realpathSync(sourcePath);
    const shipped = realpathSync(SHIPPED_SKILLS_DIR);
    if (source.startsWith(shipped + path.sep)) return true;
  } catch {
    // Missing provenance cannot grant trust. Explicit approval is checked below.
  }
  return getTrustFolderManager().isExplicitlyTrusted(sourcePath);
}

function warnOnce(sourcePath: string | undefined, reason: string): void {
  const key = sourcePath ?? '<unknown source>';
  if (warnedSources.has(key)) return;
  warnedSources.add(key);
  logger.warn(`[skills] Bash injections disabled for ${key}: ${reason}`);
}

/**
 * Resolve !`command` patterns in skill template content.
 *
 * Each occurrence of !`command` is replaced with the stdout of running
 * the command. If the command fails, the pattern is replaced with an
 * error comment.
 *
 * @param content - Skill template content with potential !`command` patterns
 * @param cwd - Working directory for command execution
 * @param sourcePath - Actual skill file loaded by the caller (required for execution)
 * @returns Content with all !`command` patterns resolved
 */
export function resolveBashInjections(content: string, cwd?: string, sourcePath?: string): string {
  if (!hasBashInjections(content)) return content;
  if (importedHostRefusal()) return content.replace(BASH_INJECTION_REGEX, '<!-- bash blocked -->');
  if (!isTrustedSource(sourcePath)) {
    warnOnce(sourcePath, 'source is not approved. Add its folder to "folders" in ~/.codebuddy/trusted-folders.json, then restart Code Buddy.');
    return content.replace(BASH_INJECTION_REGEX, '<!-- bash blocked -->');
  }

  return content.replace(BASH_INJECTION_REGEX, (_match, command: string) => {
    try {
      const validation = validateCommand(command.trim(), undefined, { allowEnvironmentInspection: false, ...(cwd ? { cwd } : {}) });
      if (!validation.valid) {
        logger.debug(`Bash injection blocked: ${validation.reason}`);
        return `<!-- bash blocked: ${command} -->`;
      }

      const env = new ShellEnvPolicy().buildEnv();
      const workingDir = cwd || process.cwd();
      const shell = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
      const args = process.platform === 'win32' ? ['/d', '/s', '/c', command.trim()] : ['-c', command.trim()];
      const caps = detectNativeSandboxCapabilities();
      // Landlock grants host /proc reads in the general shell policy. It is not
      // a substitute for a private PID namespace for skill template execution.
      if (!caps.bwrapUsable && isNativeSandboxEnabled()) {
        warnOnce(sourcePath, 'Bubblewrap PID isolation is unavailable; requested confinement cannot be applied.');
        return '<!-- bash blocked -->';
      }
      const confined = caps.bwrapUsable
        ? confineSpawn({ file: shell, args, cwd: workingDir, env, readOnlyProject: true }, {
          env: { ...process.env, CODEBUDDY_NATIVE_SANDBOX: 'bwrap' }, capabilities: caps,
        })
        : { ok: true as const, file: shell, args, env };
      if (!confined.ok) {
        warnOnce(sourcePath, confined.error);
        return '<!-- bash blocked -->';
      }
      if (importedHostRefusal()) return '<!-- bash blocked -->';
      const output = execFileSync(confined.file, confined.args, {
        timeout: BASH_INJECTION_TIMEOUT,
        cwd: workingDir,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: confined.env,
      }).trim();

      const result = output.length > MAX_OUTPUT_SIZE
        ? output.slice(0, MAX_OUTPUT_SIZE) + '\n... (truncated)'
        : output;

      logger.debug(`Bash injection resolved: ${command.slice(0, 50)}`);
      return result;
    } catch {
      // A failed sandbox/command is never retried outside the sandbox. Do not
      // log captured output: it may contain secrets from an approved command.
      logger.debug(`Bash injection failed for "${command}"`);
      return `<!-- bash error: ${command} -->`;
    }
  });
}

/**
 * Check if content contains any bash injection patterns.
 */
export function hasBashInjections(content: string): boolean {
  BASH_INJECTION_REGEX.lastIndex = 0;
  return BASH_INJECTION_REGEX.test(content);
}
