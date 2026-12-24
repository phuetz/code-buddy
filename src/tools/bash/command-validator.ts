import { normalizeCommandPaths } from '../../security/normalized-command-paths.js';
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
import { classifySecretPath, getHomeCredentialRoots, getHomeDirectories } from '../../security/secret-files.js';
import { foldPathCase, isPathInside, pathForPlatform } from '../../security/path-comparison.js';
import { parseShellCommand } from '../../security/bash-parser.js';
import { auditLogger } from '../../security/audit-logger.js';
import { checkUserDenyRules } from '../../security/bash-allowlist/deny-guard.js';
import { hasUnsafeOctalEscape } from '../../security/octal-command-escapes.js';
import { getConfiguredCodeBuddyHome } from '../../utils/codebuddy-home.js';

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

/**
 * Extract the base command from a command string
 * Handles paths, env var prefixes, and common shell constructs
 */
export function extractBaseCommand(command: string): string | null {
  // Defensive: a malformed tool call can pass a non-string command.
  if (typeof command !== 'string') return null;
  // Trim and handle empty
  const trimmed = command.trim();
  if (!trimmed) return null;

  // Skip leading environment variable assignments (VAR=value cmd)
  let remaining = trimmed;
  while (/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/.test(remaining)) {
    remaining = remaining.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, '');
  }

  // Resolve a quoted executable first. For an unquoted absolute Windows path,
  // consume through `.exe` so `C:\Program Files\...\pwsh.exe` cannot be
  // misclassified as the binary `C:\Program`.
  const quotedMatch = remaining.match(/^(?:"([^"]+)"|'([^']+)')(?:\s|$)/);
  const windowsExecutableMatch = remaining.match(
    /^((?:[A-Za-z]:|\.{1,2})\\[\s\S]*?\.exe)(?=\s|$)/i,
  );
  const tokenMatch = remaining.match(/^(\S+)/);
  let cmd = quotedMatch?.[1]
    ?? quotedMatch?.[2]
    ?? windowsExecutableMatch?.[1]
    ?? tokenMatch?.[1];
  if (cmd === undefined) return null;

  const pathParts = cmd.split(/[\\/]/).filter(Boolean);
  cmd = pathParts.at(-1) ?? cmd;

  return cmd.replace(/\.exe$/i, '').toLowerCase();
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

  // Check for multiple commands via && || ; |
  // But allow single pipes for grep, etc.
  const multiCommandPatterns = [
    { pattern: /;\s*\S/, reason: 'Command chaining with semicolon' },
    { pattern: /&&\s*\S/, reason: 'Command chaining with &&' },
    { pattern: /\|\|\s*\S/, reason: 'Command chaining with ||' },
    { pattern: /\|\s*(?:bash|sh|zsh|ksh|csh|fish|dash)\b/i, reason: 'Pipe to shell' },
  ];

  for (const { pattern, reason } of multiCommandPatterns) {
    if (pattern.test(command)) {
      // Check if this is a safe pipe (e.g., grep | wc)
      if (reason === 'Pipe to shell') {
        return { bypass: true, reason };
      }
      // For other chaining, check if the second command is safe
      // For now, we'll allow chaining but each command gets validated separately
    }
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

/**
 * Validate command for dangerous patterns
 *
 * Security checks performed (in order):
 * 1. Control characters - blocks terminal manipulation
 * 2. ANSI escape sequences - blocks display manipulation
 * 3. Shell bypass features - blocks process substitution, here-strings, etc.
 * 4. Base command blocklist - blocks known dangerous commands
 * 5. Blocked command patterns - blocks known dangerous patterns
 * 6. Protected paths - blocks access to sensitive directories
 *
 * Note: Sandbox manager validation is performed separately by the caller
 * since it requires instance state.
 */
export function validateCommand(command: string, shell?: string, options: { allowEnvironmentInspection?: boolean; cwd?: string } = {}): { valid: boolean; reason?: string } {
  // User-defined deny rules from exec-approvals.json are a HARD stop in
  // every mode — YOLO skips confirmations, never validation. Checked first so
  // a user rule wins even over commands the static checks would tolerate.
  const denyVerdict = checkUserDenyRules(command);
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

  // Check for dangerous control characters
  if (BLOCKED_CONTROL_CHARS.test(command)) {
    return {
      valid: false,
      reason: 'Command contains blocked control characters'
    };
  }

  // Check for ANSI escape sequences that could manipulate terminal
  if (ANSI_ESCAPE_PATTERN.test(command)) {
    return {
      valid: false,
      reason: 'Command contains blocked ANSI escape sequences'
    };
  }

  // Check for shell bypass features
  const bypassCheck = hasShellBypassFeatures(command);
  if (bypassCheck.bypass) {
    return {
      valid: false,
      reason: `Shell bypass blocked: ${bypassCheck.reason}`
    };
  }

  // Only inherently host-wide commands are blocked by binary name. Other
  // dangerous-looking binaries continue to the argv-aware execution policy.
  const baseCmd = extractBaseCommand(command);
  if (baseCmd && HARD_BLOCKED_COMMANDS.has(baseCmd)) {
    return {
      valid: false,
      reason: `Blocked command: ${baseCmd}`
    };
  }

  // Check for blocked patterns
  for (const pattern of BLOCKED_PATTERNS) {
    // Keep the shared table conservative for consumers outside BashTool.
    const blocked = pattern.source === /\\[0-7]{3}/.source
      ? hasUnsafeOctalEscape(command)
      : pattern.test(command);
    if (blocked) {
      return {
        valid: false,
        reason: `Blocked command pattern detected: ${pattern.source}`
      };
    }
  }

  // Check for access to blocked paths. `~`, `$HOME`, `${HOME}` (quoted or
  // not) are all expanded: a bare `.includes()` on the raw text missed
  // `cat $HOME/.ssh/id_rsa`.
  const commandWithExpandedHome = expandHomeReferences(command);
  for (const blockedPath of BLOCKED_PATHS) {
    const isWindowsPath = blockedPath.includes('\\');
    const commandVariants = [command, commandWithExpandedHome, normalizeCommandPaths(command), normalizeCommandPaths(commandWithExpandedHome)];
    const containsBlockedPath = isWindowsPath
      ? commandVariants.some((variant) =>
          variant.replace(/\//g, '\\').toLowerCase().includes(blockedPath.toLowerCase()),
        )
      : commandVariants.some((variant) => variant.includes(blockedPath));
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
  const secretToken = findCredentialPathInCommand(command, process.platform, options.cwd);
  if (secretToken) {
    auditLogger.logCommandValidation({ command, valid: false, reason: `Credential path: ${secretToken}`, source: 'command-validator' });
    return {
      valid: false,
      reason: `Access to a credential/secret file blocked: ${secretToken}`
    };
  }

  // Phase 2: AST-based validation via bash-parser
  // Parse the command into individual commands and validate each
  try {
    const parsed = parseShellCommand(command, { shell });
    const powerShellWarning = parsed.warnings.find(warning => warning.startsWith('PowerShell parser'));
    if (powerShellWarning) {
      auditLogger.logCommandValidation({
        command,
        valid: false,
        reason: powerShellWarning,
        source: 'powershell-parser',
      });
      return {
        valid: false,
        reason: `PowerShell parser refused command: ${powerShellWarning}`,
      };
    }
    for (const cmd of parsed.commands) {
      const parsedBaseCommand = extractBaseCommand(cmd.command);
      if (parsedBaseCommand && HARD_BLOCKED_COMMANDS.has(parsedBaseCommand)) {
        auditLogger.logCommandValidation({
          command,
          valid: false,
          reason: `Host-destructive command detected by parser: ${cmd.command}`,
          source: 'bash-parser',
        });
        return {
          valid: false,
          reason: `Blocked host-destructive command (AST): ${cmd.command}`,
        };
      }

      // Check subshell commands too
      if (cmd.isSubshell && parsedBaseCommand && HARD_BLOCKED_COMMANDS.has(parsedBaseCommand)) {
        auditLogger.logCommandValidation({
          command,
          valid: false,
          reason: `Dangerous command in subshell: ${cmd.command}`,
          source: 'bash-parser',
        });
        return {
          valid: false,
          reason: `Blocked command in subshell: ${cmd.command}`,
        };
      }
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

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;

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

  return filtered;
}


/**
 * Replace `~`, `$HOME`, `${HOME}` with the home directory (POSIX shells).
 * Only the forms a shell would expand to the home directory are handled.
 */
export function expandHomeReferences(command: string, platform: NodeJS.Platform = process.platform): string {
  const profile = getConfiguredCodeBuddyHome();
  const expanded = profile
    ? command.replace(/\$\{CODEBUDDY_HOME\}|\$CODEBUDDY_HOME(?![A-Za-z0-9_])/g, () => pathForPlatform(platform).resolve(profile))
    : command;
  const home = getHomeDirectories(platform)[0];
  if (!home) return expanded;
  return expanded
    .replace(/\$\{HOME\}/g, home)
    .replace(/\$HOME(?![A-Za-z0-9_])/g, home)
    .replace(/(^|[\s'"=:(])~(?=[\\/]|$|[\s'";|&)])/g, (_m, lead: string) => `${lead}${home}`);
}

/**
 * A shell token names a secret even when it is not under a credential root:
 * a `.env*` / `*.env` glob, or a basename (including the path after `HEAD:`).
 * `.env.example` and the other classified templates are not globs and stay allowed.
 */
function tokenNamesSecret(
  token: string,
  paths: ReturnType<typeof pathForPlatform>,
  platform: NodeJS.Platform,
): boolean {
  const pieces = new Set<string>([token]);
  for (const part of token.split(':')) {
    if (part) pieces.add(part);
  }
  for (const piece of pieces) {
    const lower = paths.basename(piece).toLowerCase();
    if (!lower || lower === '.' || lower === '..') continue;
    const glob = /[*?[\]{}]/.test(lower);
    if (glob && (lower.startsWith('.env') || lower.endsWith('.env'))) return true;
    if (!glob && classifySecretPath(lower, undefined, { platform }).secret) return true;
  }
  return false;
}

/** Universal credential store names, dangerous even as a relative path in bash. */
const BASH_CREDENTIAL_BASENAMES = new Set([
  'codex-auth.json',
  'xai-auth.json',
  'gemini-auth.json',
  'nous_auth.json',
  'mcp-tokens.json',
  'auth-profiles.json',
  '.credentials.json',
  'credentials.enc',
  '.git-credentials',
]);

/** Readers that dump a whole directory tree when handed a credential root. */
const RECURSIVE_READERS = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'tar', 'zip', '7z', 'cp', 'rsync', 'scp',
  'find', 'cat', 'xargs', 'base64', 'xxd', 'od', 'strings', 'head', 'tail', 'less', 'more',
  'get-content', 'select-string', 'copy-item', 'curl', 'wget', 'nc', 'ncat', 'socat', 'python', 'python3', 'node', 'perl', 'ruby',
  'awk', 'sed', 'diff', 'cmp', 'tee', 'openssl',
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
): string | null {
  if (typeof command !== 'string' || !command) return null;
  // Both POSIX-style escapes (`codex-auth\.json`) and Windows separators
  // (`C:\Users\...`) can occur on Windows. Check both interpretations before
  // allowing the command; expanding HOME afterwards preserves its separators.
  const unquoted = command
    .replace(/\$(?:""|'')/g, '')
    .replace(/["']/g, '');
  const variants = [expandHomeReferences(unquoted.replace(/\\([^\n])/g, '$1'), platform)];
  if (platform === 'win32') {
    // Preserve literal Windows separators too: replacing every backslash can
    // turn a doubled separator into an invalid mixed separator sequence.
    variants.unshift(expandHomeReferences(unquoted, platform));
    variants.push(expandHomeReferences(unquoted.replace(/\\([^\n])/g, '/$1'), platform));
  }
  const roots = getHomeCredentialRoots({ platform });
  // Decided on the original text: the readings above drop backslashes, after
  // which an escaped separator looks like the start of another command.
  const allowPrintfFormat = !/[\\`^][;|&]/.test(command);
  for (const expanded of new Set(variants)) {
    const found = findCredentialPathInExpandedCommand(expanded, platform, roots, cwd, allowPrintfFormat);
    if (found) return found;
  }
  // Keep the existing scan of shell fragments, and also inspect quoted operands
  // as a whole. A profile path can contain spaces on either shell.
  if (!/["']/.test(command)) return null;
  return findCredentialPathInExpandedCommand(expandHomeReferences(command, platform), platform, roots, cwd, allowPrintfFormat, true);
}

function findCredentialPathInExpandedCommand(
  expanded: string,
  platform: NodeJS.Platform,
  roots: readonly string[],
  cwd: string,
  allowPrintfFormat: boolean,
  preserveQuotes = false,
): string | null {
  const paths = pathForPlatform(platform);
  const fold = (value: string): string => foldPathCase(value, platform);
  const tokenPattern = preserveQuotes
    ? /(?:'(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s`;|&<>()=,"'])+/g
    : /[^\s`;|&<>()=,]+/g;
  const tokenMatches = [...expanded.matchAll(tokenPattern)];
  const tokens = tokenMatches.map(([token]) => {
    if (!preserveQuotes) return token;
    return token.replace(/'((?:[^']|'')*)'|"((?:[^"]|"")*)"/g,
      (_match, single: string | undefined, double: string | undefined) => {
        if (single !== undefined) return platform === 'win32' ? single.replace(/''/g, "'") : single.replace(/''/g, '');
        return (double ?? '').replace(/""/g, platform === 'win32' ? '"' : '');
      });
  });
  const words = new Set(
    tokens.map((token) => token.split(/[\\/]/).filter(Boolean).at(-1)?.toLowerCase() ?? ''),
  );
  const usesRecursiveReader = Array.from(words).some((word) => RECURSIVE_READERS.has(word));

  // A dynamic suffix under a credential root cannot be resolved statically.
  // Refuse that narrow case for readers before tokenization splits `$()`.
  if (usesRecursiveReader) {
    const dynamicPath = expanded.split(/[\s;|&<>]+/).find((token) =>
      roots.some((root) => {
        const normalizedRoot = platform === 'win32' ? root.replace(/\\/g, '/') : root;
        const normalizedToken = platform === 'win32' ? token.replace(/\\/g, '/') : token;
        const separator = platform === 'win32' ? '/' : paths.sep;
        return fold(normalizedToken).includes(fold(`${normalizedRoot}${separator}`)) && /\$|`/.test(token);
      }),
    );
    if (dynamicPath) return dynamicPath;
  }

  // `cd <credential root>` then a RELATIVE name: resolve relative tokens
  // against the last `cd` target seen in the command text.
  let cdTarget = platform === process.platform ? cwd : getHomeDirectories(platform)[0] ?? paths.sep;
  let commandStart = 0;
  let scannedThrough = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const raw = tokens[i] ?? '';
    const offset = tokenMatches[i]?.index ?? 0;
    for (; scannedThrough < offset; scannedThrough += 1) {
      if (/[;|&]/.test(expanded[scannedThrough] ?? '')) {
        // `>&`, `<&` and `>|` are redirections inside the same command.
        if (/[<>]/.test(expanded[scannedThrough - 1] ?? '')) continue;
        commandStart = scannedThrough + 1;
      }
    }
    scannedThrough = offset + (tokenMatches[i]?.[0].length ?? 0);
    const token = raw.replace(/^--?[A-Za-z0-9-]+=/, '');
    // `{ ...process.env }` in a script written by a heredoc is JavaScript,
    // not a `.env` file: only these two exact expressions are exempt.
    if (/^[{[]*(?:\.\.\.)?(?:process|import\.meta)\.env[}\]]*$/.test(token)) continue;
    // An exact shell exit-status expansion is a scalar, not a '?' pathname glob.
    // Embedded paths (e.g. x$?.env) still pass through the credential checks.
    if (token === '$?' || token === '${?}') continue;
    const base = paths.basename(token).toLowerCase();
    if (BASH_CREDENTIAL_BASENAMES.has(base)) return raw;
    if (i > 0 && (tokens[i - 1] === 'cd' || tokens[i - 1] === 'pushd')) {
      cdTarget = paths.isAbsolute(token) ? paths.normalize(token) : paths.resolve(cdTarget, token);
    }
    let candidate = token;
    if (!paths.isAbsolute(token)) {
      if (token.startsWith('-')) continue;
      candidate = paths.resolve(cdTarget, token);
    }
    const normalized = paths.normalize(candidate).replace(/[\\/]+$/, '') || paths.sep;
    // A simple copy of a public template to a new .env is a supported
    // scaffolding operation. The source remains subject to the read guard.
    if (tokens[0] === 'cp' && i === tokens.length - 1 &&
      tokens.length === 3 && !classifySecretPath(tokens[1] ?? '', undefined, { platform }).secret) continue;
    if (classifySecretPath(normalized, undefined, { platform }).secret) return raw;
    // Globs and `git show HEAD:name` never resolve to a classified path, and
    // a relative name outside a credential root used to skip the rest.
    if (tokenNamesSecret(token, paths, platform)) return raw;
    let canonical = normalized;
    if (platform === process.platform) {
      try { canonical = fs.realpathSync(normalized); } catch { /* missing path */ }
    }
    const underRoot = roots.find((root) => isPathInside(canonical, root, platform));
    if (!underRoot) continue;
    if (/[*?[\]{}]/.test(normalized)) return raw;
    const isCdTarget = i > 0 && (tokens[i - 1] === 'cd' || tokens[i - 1] === 'pushd');
    let isDirectory = false;
    let exists = false;
    if (platform === process.platform) {
      try {
        isDirectory = fs.statSync(normalized).isDirectory();
        exists = true;
      } catch { /* missing path */ }
    }
    // A simulated platform may not have the directory on this host. A
    // directory-shaped operand under a credential root is still unsafe.
    // printf 'EXIT_CODE=%s\n' is an escape, not a one-letter directory. A
    // Windows separator reading turns it into %s/n: exempt that format only
    // in its own printf command; the same operand given to a reader is checked.
    let printfFormatEscape = false;
    const formatPattern = platform === 'win32'
      ? /^(?:[A-Za-z_][A-Za-z0-9_]*=)?%[-+#0-9.*]*[a-zA-Z][\\/][nrt]$/
      : /^(?:[A-Za-z_][A-Za-z0-9_]*=)?%[-+#0-9.*]*[a-zA-Z]\\[nrt]$/;
    if (allowPrintfFormat && offset - commandStart <= 256 && formatPattern.test(raw)) {
      const beforeFormat = expanded.slice(commandStart, offset);
      // The label is either part of the quoted operand or split before it.
      printfFormatEscape = raw.startsWith('%')
        ? /^\s*printf\s+(?:[A-Za-z_][A-Za-z0-9_]*=)?$/.test(beforeFormat)
        : /^\s*printf\s+$/.test(beforeFormat);
    }
    if (usesRecursiveReader && !isCdTarget && !printfFormatEscape &&
      (isDirectory || (!exists && /[\\/]/.test(token) && !paths.extname(normalized)))) return raw;
  }
  return null;
}
