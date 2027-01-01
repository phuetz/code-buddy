import { foldedCommand, joinCommandLines, programName } from '../../security/normalized-command-paths.js';
/**
 * Command validation and environment filtering for BashTool.
 *
 * Contains:
 * - extractBaseCommand: Parses the base command from a shell string
 * - hasShellBypassFeatures: Detects shell features that could bypass validation
 * - validateCommand: Full security validation pipeline
 * - getFilteredEnv: Environment variable filtering for child processes
 *   (uses ShellEnvPolicy for user-configurable overrides — Codex-inspired #8)
 */

import {
  BLOCKED_PATTERNS,
  BLOCKED_CONTROL_CHARS,
  ANSI_ESCAPE_PATTERN,
  SAFE_ENV_VARS,
  BLOCKED_PATHS,
} from './security-patterns.js';
import * as fs from 'node:fs';
import { commandCredentialGuard, isEnvTemplate, isWindowsCredentialPattern } from '../../security/secret-files.js';
import { createPathLookup } from '../../security/protected-project-paths.js';
import { restrictionPath, pathForPlatform } from '../../security/path-comparison.js';
import { analyzeShellCommand, refusalWords, type CommandAnalysis } from '../../security/command-analysis.js';
import { type ParsedCommand } from '../../security/bash-parser.js';
import { DANGEROUS_COMMANDS } from '../../security/dangerous-command-data.js';
import { auditLogger } from '../../security/audit-logger.js';
import { checkUserDenyRules } from '../../security/bash-allowlist/deny-guard.js';
import { hasUnsafeOctalEscape } from '../../security/octal-command-escapes.js';

/**
 * Commands whose purpose is inherently host-wide and catastrophic.  Useful
 * workspace operations such as rm/chmod and user-service control are no longer
 * rejected merely by binary name; ExecPolicy confines or prompts for them.
 */
const HARD_BLOCKED_COMMANDS = new Set([
  'wipefs', 'mkfs', 'fdisk', 'parted', 'dd',
  'reboot', 'shutdown', 'poweroff', 'halt', 'init',
  'iptables', 'ip6tables', 'nft', 'firewall-cmd',
  'mount', 'umount',
  'insmod', 'rmmod', 'modprobe', 'sysctl',
  'useradd', 'userdel', 'usermod', 'groupadd',
  'passwd', 'chpasswd', 'visudo',
  // Windows host-wide disk, registry, boot and shadow-copy administration.
  'format', 'format-volume', 'diskpart', 'reg', 'bcdedit', 'vssadmin',
]);

export function reviewWarning(text: string): string {
  const words = text.toLowerCase().replace(/\\\n|["']/g, '').split(/[^a-z0-9-]+/);
  const hits = [...new Set(words.filter(word => HARD_BLOCKED_COMMANDS.has(word) || DANGEROUS_COMMANDS.has(word) ||
    /^(lessons|approve|discard|accept|restore|decline|compare|remove-item)$/.test(word)))];
  return hits.length ? ` Vérifiez « ${hits.join(' », « ')} ».` : '';
}

// The parser has already located the command and removed shell prefixes.
// Only the CLI can establish whether a reviewer is actually present.
function lessonDecision({ command, args: operands }: Pick<ParsedCommand, 'command' | 'args'>): boolean {
  if (!/^(?:(?:code-)?buddy|node|tsx|npx|npm|pnpm|yarn)$/.test(programName(command))) return false;
  const words = operands.map(word => word.toLowerCase());
  const start = words.indexOf('lessons');
  if (start < 0) return false;
  const group = words.findIndex((word, i) => i > start && /^(retirement|candidates?|\$.*)$/.test(word));
  return group > start && words.slice(group + 1).some(word =>
    /^(accept|decline|restore|approve|discard)$/.test(word) ||
    (word === 'compare' && words.some(arg => /^--budget(?:=|$)/.test(arg))));
}

/**
 * Extract the base command from a command string
 * Handles paths, env var prefixes, and common shell constructs
 */
export function extractBaseCommand(command: string): string | null {
  if (typeof command !== 'string') return null;
  const text = command.trim().replace(/^(?:[A-Za-z_]\w*\+?=\S*\s+)+/, '');
  const quoted = text.match(/^(?:"([^"]+)"|'([^']+)')(?:\s|$)/);
  const windows = text.match(/^(?:[A-Za-z]:|\.{1,2})\\[\s\S]*?\.(?:exe|com|bat|cmd|ps1)(?=\s|$)/i);
  const token = quoted?.[1] ?? quoted?.[2] ?? windows?.[0] ?? text.match(/^\S+/)?.[0];
  return token ? programName(token) : null;
}

/**
 * Check if command uses shell features that could bypass validation
 */
export function hasShellBypassFeatures(command: string): { bypass: boolean; reason?: string } {
  const powerShellBypassPatterns = [
    {
      pattern: /(?:^|[|;&]\s*|\s)(?:invoke-expression|iex)(?=\s|$)/i,
      reason: 'PowerShell Invoke-Expression execution detected',
    },
    {
      pattern: /(?:^|[|;&]\s*)start-process(?=\s|$)/i,
      reason: 'PowerShell Start-Process execution detected',
    },
    {
      pattern: /(?:^|[|;&]\s*)\.\\[^\s"'|;&]+\.ps1(?=\s|$)/i,
      reason: 'Direct PowerShell script execution detected',
    },
    {
      pattern: /\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*-(?:encodedcommand|enc)(?=\s|$)/i,
      reason: 'PowerShell encoded command detected',
    },
  ];

  for (const { pattern, reason } of powerShellBypassPatterns) {
    if (pattern.test(command)) return { bypass: true, reason };
  }

  if (/\|\s*(?:bash|sh|zsh|ksh|csh|fish|dash)\b/i.test(command)) {
    return { bypass: true, reason: 'Pipe to shell' };
  }

  // Check for process substitution
  if (/[<>]\(/.test(command)) {
    return { bypass: true, reason: 'Process substitution detected' };
  }

  // Check for here-string/here-doc that could contain encoded payloads
  if (/<<</.test(command)) {
    return { bypass: true, reason: 'Here-string detected' };
  }

  return { bypass: false };
}

/** Unknown syntax always fails validation. Only a fresh local review can proceed. */
export type CommandValidation = { valid: boolean; reason?: string; unknown?: never }
  | { valid: false; unknown: true; reason: string };

type ValidationOptions = {
  allowEnvironmentInspection?: boolean;
  cwd?: string;
  parsed?: CommandAnalysis;
  checkRestrictions?: (blockedForms: ReturnType<typeof createPathLookup>['blockedForms']) => CommandValidation;
};

export function validateCommand(command: string, shell?: string, options: ValidationOptions = {}): CommandValidation {
  command = joinCommandLines(command, shell);
  // User-defined deny rules from exec-approvals.json are a HARD stop in
  // every mode — YOLO skips confirmations, never validation. Checked first so
  // a user rule wins even over commands the static checks would tolerate.
  let parsed: CommandAnalysis;
  try { parsed = options.parsed ?? analyzeShellCommand(command, options.cwd, shell); }
  catch { return { valid: false, reason: 'Shell parser failed unexpectedly; command refused' }; }
  const lookup = createPathLookup();
  const restrictions = options.checkRestrictions?.(lookup.blockedForms);
  if (restrictions && !restrictions.valid && !restrictions.unknown) return restrictions;
  const denyVerdict = checkUserDenyRules(command, options.cwd, parsed);
  if (denyVerdict.denied) {
    return {
      valid: false,
      reason:
        `Blocked by user deny rule "${denyVerdict.pattern}"` +
        (denyVerdict.description ? ` (${denyVerdict.description})` : '') +
        ' — review exec-approvals.json in the Code Buddy data directory',
    };
  }

  // Skills cannot inspect the parent environment, including through shell
  // wrappers such as `command printenv`. Normal Bash semantics stay unchanged.
  if (options.allowEnvironmentInspection === false &&
      /(?:^|[\s|;&])["']?(?:[^\s"'|;&]*[/\\])?(?:printenv|env|set|export|get-childitem|gci)["']?(?=\s|$|[|;&])/i.test(command)) {
    return { valid: false, reason: 'Environment inspection is blocked in skill injections' };
  }

  if (BLOCKED_CONTROL_CHARS.test(command)) return { valid: false, reason: 'Command contains blocked control characters' };
  if (ANSI_ESCAPE_PATTERN.test(command)) return { valid: false, reason: 'Command contains blocked ANSI escape sequences' };
  const bypassCheck = hasShellBypassFeatures(command);
  if (bypassCheck.bypass) return { valid: false, reason: `Shell bypass blocked: ${bypassCheck.reason}` };

  const baseCmd = extractBaseCommand(command);
  if (baseCmd && HARD_BLOCKED_COMMANDS.has(baseCmd)) return { valid: false, reason: `Blocked command: ${baseCmd}` };

  for (const pattern of BLOCKED_PATTERNS) {
    // Keep the shared table conservative for consumers outside BashTool.
    const blocked = pattern.source === /\\[0-7]{3}/.source
      ? hasUnsafeOctalEscape(command)
      : pattern.test(command);
    if (blocked) return { valid: false, reason: `Blocked command pattern detected: ${pattern.source}` };
  }

  // Check for access to blocked paths. `~`, `$HOME`, `${HOME}` (quoted or
  // not) are all expanded: a bare `.includes()` on the raw text missed
  // `cat $HOME/.ssh/id_rsa`.
  const commandVariants = parsed.variants;
  for (const blockedPath of BLOCKED_PATHS) {
    const forms = lookup.blockedForms(blockedPath);
    const containsBlockedPath = forms.some(form => {
      const normalize = form.includes('\\')
        ? (value: string) => restrictionPath(value.replace(/\//g, '\\')).key.toLowerCase()
        : (value: string) => restrictionPath(value).key;
      const blocked = normalize(form);
      return commandVariants.some(variant => normalize(variant).includes(blocked));
    });
    if (containsBlockedPath) {
      auditLogger.logCommandValidation({ command, valid: false, reason: `Protected path: ${blockedPath}`, source: 'command-validator' });
      return {
        valid: false,
        reason: `Access to protected path blocked: ${blockedPath}`
      };
    }
  }

  // Credential files (codex-auth.json, ~/.codebuddy/*.env, *auth*.json under
  // the Code Buddy / sibling CLI homes, private keys…) — same deny list as the
  // file tools (src/security/secret-files.ts). Best-effort on the command
  // text: a path assembled at runtime by the interpreter is out of reach of
  // this static filter. In particular, this does not protect Git objects.
  const secretToken = findCredentialPathInCommand(command, process.platform, options.cwd, parsed);
  if (secretToken) {
    auditLogger.logCommandValidation({ command, valid: false, reason: `Credential path: ${secretToken}`, source: 'command-validator' });
    return {
      valid: false,
      reason: `Access to a credential/secret file blocked: ${secretToken}`
    };
  }

  try {
    const reserved = { valid: false, reason: 'Lesson decisions require human review outside the command tool' };
    for (const group of [parsed.commands, refusalWords(parsed)]) {
      for (const cmd of group) {
        if (lessonDecision({ command: cmd.name, args: cmd.args }) || ('raw' in cmd && /^[a-z]:\\/i.test(cmd.raw) &&
            lessonDecision({ ...cmd, command: cmd.raw.split(/\s/)[0]! }))) return reserved;
        if (HARD_BLOCKED_COMMANDS.has(cmd.name)) {
          auditLogger.logCommandValidation({ command, valid: false, reason: `Host-destructive command detected by parser: ${cmd.name}`, source: 'bash-parser' });
          return { valid: false, reason: `Blocked host-destructive command (AST): ${cmd.name}` };
        }
      }
    }
    if (parsed.clearsEnvironment || /\bCODEBUDDY_TOOL_SUBPROCESS\b/i.test(foldedCommand(command).replace(/["'\\]/g, ''))) {
      return { valid: false, reason: 'Tool subprocess environment must be preserved' };
    }
    const warning = parsed.warnings.find(w => w.startsWith('PowerShell parser')) ?? parsed.warnings[0];
    if (warning) {
      const native = warning.startsWith('PowerShell parser');
      auditLogger.logCommandValidation({
        command, valid: false, reason: warning, source: native ? 'powershell-parser' : 'bash-parser',
      });
      return { valid: false, unknown: true, reason: `${native ? 'PowerShell' : 'Shell'} parser refused command: ${warning}` };
    }
  } catch {
    auditLogger.logCommandValidation({
      command,
      valid: false,
      reason: 'Shell parser failed unexpectedly',
      source: 'command-validator',
    });
    return {
      valid: false,
      reason: 'Shell parser failed unexpectedly; command refused',
    };
  }

  // A reviewable result must never hide an absolute refusal above.
  if (restrictions?.unknown) return restrictions;
  auditLogger.logCommandValidation({ command, valid: true, source: 'command-validator' });
  return { valid: true };
}

/**
 * Filter environment variables to only include safe ones
 * This prevents credential leakage to child processes
 *
 * Security measures:
 * - Only allowlisted variable names are passed through
 * - Values containing shell metacharacters are sanitized
 * - Values that look like secrets are excluded
 */
export function getFilteredEnv(): Record<string, string> {
  const filtered: Record<string, string> = {};

  // Patterns that suggest a value is a secret (even if var name is allowed)
  const secretPatterns = [
    /^sk-[a-zA-Z0-9]{20,}$/,      // OpenAI-style keys
    /^xai-[a-zA-Z0-9]{20,}$/,     // xAI keys
    /^ghp_[a-zA-Z0-9]{36}$/,      // GitHub PAT
    /^gho_[a-zA-Z0-9]{36}$/,      // GitHub OAuth
    /^github_pat_/i,              // GitHub fine-grained PAT
    /^AKIA[A-Z0-9]{16}$/,         // AWS Access Key
    /^npm_[a-zA-Z0-9]{36}$/,      // NPM token
    /^eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/, // JWT
    /^[a-f0-9]{64}$/i,            // Hex-encoded secrets (64 chars)
    /^-----BEGIN.*PRIVATE KEY-----/m, // Private keys
  ];

  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    // Windows preserves registry spelling (Path, ComSpec, ...). Plain
    // objects lose process.env's case-insensitive lookup.
    const key = process.platform === 'win32' ? name.toUpperCase() : name;

    // Only allow safe variable names
    if (!SAFE_ENV_VARS.has(key)) continue;

    // Check if value looks like a secret
    const looksLikeSecret = secretPatterns.some(pattern => pattern.test(value));
    if (looksLikeSecret) continue;

    // Sanitize value - remove control characters
    // eslint-disable-next-line no-control-regex
    const sanitized = value.replace(/[\x00-\x1f\x7f]/g, '');

    filtered[key] = sanitized;
  }

  // Note: ShellEnvPolicy (src/security/shell-env-policy.ts) provides a
  // user-configurable layer on top of this base filter for `set` overrides
  // (e.g. NODE_ENV=production injected into every subprocess). Callers can
  // apply it after getFilteredEnv() if needed.

  return { ...filtered, NoDefaultCurrentDirectoryInExePath: '1' };
}


export { expandHomeReferences } from '../../security/normalized-command-paths.js';

/**
 * A shell token names a secret even when it is not under a credential root:
 * a `.env*` / `*.env` glob, or a basename (including the path after `HEAD:`).
 * `.env.example` and the other classified templates are not globs and stay allowed.
 */
function tokenNamesSecret(
  token: string,
  paths: ReturnType<typeof pathForPlatform>,
  isSecret: (file: string) => boolean,
): boolean {
  if (!/[:*?[\]{}]/.test(token)) return false;
  const pieces = new Set<string>([token]);
  for (const part of token.split(':')) {
    if (part) pieces.add(part);
  }
  for (const piece of pieces) {
    const lower = paths.basename(piece).toLowerCase();
    if (!lower || lower === '.' || lower === '..') continue;
    const glob = /[*?[\]{}]/.test(lower);
    if (glob && (lower.startsWith('.env') || lower.endsWith('.env'))) return true;
    if (!glob && isSecret(lower)) return true;
  }
  return false;
}

/** Readers that dump a whole directory tree when handed a credential root. */
const RECURSIVE_READERS = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'tar', 'zip', '7z', 'cp', 'rsync', 'scp',
  'find', 'cat', 'xargs', 'base64', 'xxd', 'od', 'strings', 'head', 'tail', 'less', 'more',
  'get-content', 'select-string', 'copy-item', 'curl', 'wget', 'nc', 'ncat', 'socat', 'python', 'python3', 'node', 'perl', 'ruby',
  'awk', 'sed', 'diff', 'cmp', 'tee', 'openssl', 'sort', 'uniq', 'git',
]);

/**
 * Return the first token of `command` that designates a credential file (or a
 * glob / recursive read over a credential root), or null. Relative names are
 * those of `cwd`, the directory the command will run in.
 */
export function findCredentialPathInCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
  cwd: string = process.cwd(),
  parsed?: CommandAnalysis,
): string | null {
  if (typeof command !== 'string' || !command) return null;
  const analysis = parsed ?? analyzeShellCommand(platform === 'win32' ? command.replaceAll("''", "'\\''") : command, cwd, 'sh', platform);
  const { roots, isSecret } = commandCredentialGuard(platform);
  const paths = pathForPlatform(platform);
  const reader = analysis.commands.some(c => RECURSIVE_READERS.has(c.name)) ||
    analysis.fallback.some(words => words.some(word => RECURSIVE_READERS.has(programName(word))));
  const entries = analysis.commands.flatMap(c => c.paths);
  const single = analysis.commands.length === 1 ? analysis.commands[0] : undefined;
  const scaffold = single?.command === 'cp' && single.args.length === 2 && !analysis.hasRedirection &&
    !analysis.warnings.length && isEnvTemplate(paths.basename(single.args[0]!));
  for (const { token, normalized, canonical, directory, index } of [...entries, ...analysis.uncertain]) {
    if (!token || token === '$?' || token === '${?}' || /^[{[]*(?:\.\.\.)?(?:process|import\.meta)\.env[}\]]*$/.test(token)) continue;
    if (platform === 'win32' && isWindowsCredentialPattern(token)) return token;
    if (scaffold && index === 1 && paths.basename(normalized) === '.env' && normalized === canonical) continue;
    for (const file of new Set([normalized, canonical])) {
      if (isSecret(file) || tokenNamesSecret(file, paths, isSecret)) return token;
      if (!roots.some(root => restrictionPath(file, platform).inside(root))) continue;
      if (directory && (!single || !/^(cd|set-location)$/.test(single.name))) return token;
      if (/[*?[\]{}]/.test(file) || (reader && /[$`]/.test(token))) return token;
      if (!reader || directory || !/[\\/]/.test(token) && platform !== process.platform) continue;
      if (!/[\\`^][;|&]/.test(command) && /^(?:[\w]+=)?%[-+#0-9.*]*[a-z][\\/][nrt]$/i.test(token) &&
          analysis.commands.some(c => c.name === 'printf' && c.args[0]?.endsWith(token))) continue;
      const stat = platform === process.platform ? fs.statSync(file, { throwIfNoEntry: false }) : undefined;
      if (stat?.isDirectory() || (!stat && /[\\/]/.test(token) && !paths.extname(file))) return token;
    }
  }
  return null;
}
