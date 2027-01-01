import { getShellConfiguration } from '../utils/shell-configuration.js';
import { joinCommandLines } from './normalized-command-paths.js';
import { validateCommand as validateShell, type CommandValidation } from '../tools/bash/command-validator.js';
import { restrictionPath } from './path-comparison.js';
import { createPathLookup } from './protected-project-paths.js';
import { analyzeShellCommand } from './command-analysis.js';
import path from 'path';
import os from 'os';
import { DANGEROUS_COMMAND_BLOCK_PATTERNS } from './dangerous-command-data.js';
import { addNativeSandboxAdditionalPath } from './native-sandbox.js';

export interface SandboxConfig {
  // Filesystem restrictions
  allowedPaths: string[];
  readOnlyPaths: string[];
  blockedPaths: string[];

  // Network restrictions
  networkEnabled: boolean;
  allowedDomains?: string[];

  // Execution limits
  timeoutMs: number;
  maxOutputSize: number;

  // Sandbox method
  method: 'none' | 'firejail' | 'docker' | 'native';
}

const DEFAULT_BLOCKED_PATHS = [
  path.join(os.homedir(), '.ssh'),
  path.join(os.homedir(), '.gnupg'),
  path.join(os.homedir(), '.aws'),
  path.join(os.homedir(), '.config/gcloud'),
  path.join(os.homedir(), '.kube'),
  path.join(os.homedir(), '.docker'),
  path.join(os.homedir(), '.npmrc'),
  path.join(os.homedir(), '.gitconfig'),
  path.join(os.homedir(), '.netrc'),
  path.join(os.homedir(), '.env'),
  path.join(os.homedir(), '.config/gh'),
  '/etc/passwd',
  '/etc/shadow',
  '/etc/sudoers',
];


/**
 * Sandbox policy for shell commands: validates a command against the dangerous-pattern
 * and blocked-path lists (used by BashTool) and holds the allowed/blocked path config.
 * It does not execute anything; execution isolation lives in `native-sandbox.ts`.
 */
export class SandboxManager {
  private config: SandboxConfig;

  constructor(config?: Partial<SandboxConfig>) {
    this.config = {
      allowedPaths: [process.cwd()],
      readOnlyPaths: [],
      blockedPaths: DEFAULT_BLOCKED_PATHS,
      networkEnabled: true,
      timeoutMs: 30000,
      maxOutputSize: 1024 * 1024, // 1MB
      method: 'native',
      ...config
    };
  }

  /**
   * Validate a command before execution
   */
  validateCommand(command: string, cwd?: string): CommandValidation {
    const shell = getShellConfiguration().executable;
    command = joinCommandLines(command, shell);
    const parsed = analyzeShellCommand(command, cwd, shell);
    return validateShell(command, shell, {
      cwd, parsed,
      checkRestrictions: forms => {
        // Overrides may add restrictions, never waive the configured ones.
        const base = SandboxManager.checkRestrictions(command, parsed, this.config.blockedPaths, forms);
        if (!base.valid || this.checkRestrictions === SandboxManager.defaultRestrictions) return base;
        return this.checkRestrictions(command, cwd, parsed);
      },
    });
  }

  checkRestrictions(command: string, cwd?: string, parsed = analyzeShellCommand(command, cwd, getShellConfiguration().executable)): CommandValidation {
    return SandboxManager.checkRestrictions(command, parsed, this.config.blockedPaths, createPathLookup().blockedForms);
  }

  private static readonly defaultRestrictions = SandboxManager.prototype.checkRestrictions;

  private static checkRestrictions(command: string, parsed: ReturnType<typeof analyzeShellCommand>,
    blockedPaths: string[], blockedForms: ReturnType<typeof createPathLookup>['blockedForms']): CommandValidation {
    command = joinCommandLines(command, getShellConfiguration().executable);
    for (const pattern of DANGEROUS_COMMAND_BLOCK_PATTERNS) {
      if (pattern.test(command)) return { valid: false, reason: `Potentially dangerous command pattern detected: ${pattern}` };
    }

    const normalizeForPathMatch = (value: string): string => restrictionPath(value.replace(/\\/g, '/')).key.toLowerCase();
    const variants = parsed.variants.map(normalizeForPathMatch);
    for (const blockedPath of blockedPaths) {
      const forms = blockedForms(blockedPath);
      if (forms.some(form => variants.some(text => text.includes(normalizeForPathMatch(form))))) {
        return { valid: false, reason: `Access to blocked path: ${blockedPath}` };
      }
    }

    // Check for shell escapes and injection attempts
    const dangerousChars = ['`', '$(', '${', '|&', '&&', '||', ';'];
    const hasMultipleCommands = dangerousChars.some(char => command.includes(char));

    // Allow piping for common safe operations
    const safePipes = ['grep', 'rg', 'head', 'tail', 'wc', 'sort', 'uniq', 'awk', 'sed', 'cut', 'less', 'more'];
    if (hasMultipleCommands && command.includes('|')) {
      const parts = command.split('|').map(p => p.trim().split(' ')[0] ?? '');
      const allSafe = parts.every(cmd => safePipes.includes(cmd) || !cmd.includes('$'));
      if (!allSafe && command.includes('$(')) {
        return {
          valid: false,
          reason: 'Command substitution detected. Use explicit commands instead.'
        };
      }
    }

    return { valid: true };
  }

  /**
   * Get current sandbox configuration
   */
  getConfig(): SandboxConfig {
    return { ...this.config };
  }

  /**
   * Update sandbox configuration
   */
  updateConfig(updates: Partial<SandboxConfig>): void {
    this.config = { ...this.config, ...updates };
  }

  /**
   * Add a path to blocked list
   */
  blockPath(pathToBlock: string): void {
    const resolved = path.resolve(pathToBlock);
    if (!this.config.blockedPaths.includes(resolved)) {
      this.config.blockedPaths.push(resolved);
    }
  }

  /**
   * Add a path to allowed list
   */
  allowPath(pathToAllow: string): void {
    const resolved = path.resolve(pathToAllow);
    if (!this.config.allowedPaths.includes(resolved)) {
      this.config.allowedPaths.push(resolved);
    }
    if (this === sandboxManagerInstance) {
      addNativeSandboxAdditionalPath(resolved);
    }
  }

  /**
   * Format sandbox status for display
   */
  formatStatus(): string {
    const lines = [
      'Sandbox Configuration:',
      `  Method: ${this.config.method}`,
      `  Network: ${this.config.networkEnabled ? 'enabled' : 'disabled'}`,
      `  Timeout: ${this.config.timeoutMs}ms`,
      `  Blocked paths: ${this.config.blockedPaths.length}`,
      `  Allowed paths: ${this.config.allowedPaths.length}`
    ];
    return lines.join('\n');
  }
}

// Singleton instance
let sandboxManagerInstance: SandboxManager | null = null;

export function getSandboxManager(config?: Partial<SandboxConfig>): SandboxManager {
  if (!sandboxManagerInstance) {
    sandboxManagerInstance = new SandboxManager(config);
  }
  return sandboxManagerInstance;
}

export function resetSandboxManager(): void {
  sandboxManagerInstance = null;
}
