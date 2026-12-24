import { previewText } from './project-file.js';
/**
 * Declarative Permission Rules
 *
 * Standard declarative rules: Bash(npm *), Edit(src/**), Read, Glob
 * Stored in .codebuddy/settings.json under permissions.allow/deny
 *
 * Pattern syntax:
 *   "Read"            → allow all Read operations
 *   "Bash(npm *)"     → allow bash commands starting with "npm "
 *   "Bash(git *)"     → allow bash commands starting with "git "
 *   "Edit(src/**)"    → allow edits to files under src/
 *   "Write(docs/*)"   → allow writes to docs/ directory
 *
 * Checked BEFORE Guardian Agent — declarative rules are fast O(n) checks.
 */

import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../utils/logger.js';
import { allowProjectConfig, isProjectConfigTrusted } from './project-trust.js';
import { matchGlobPatterns, resolvePathPattern } from '../utils/glob-utils.js';
import { TOOL_ALIASES } from '../tools/registry/tool-alias-map.js';

// ============================================================================
// Types
// ============================================================================

export type PermissionDecision = 'allow' | 'ask' | 'deny';

export interface DeclarativePermissionExplanation {
  decision: PermissionDecision;
  matchedRule?: string;
}

export interface DeclarativePermissions {
  allow?: string[];
  deny?: string[];
}

interface ParsedRule {
  toolName: string;
  argPattern: string | null; // null = match all args
}

function normalizePermissionToolName(name: string): string {
  const lower = name.toLowerCase();
  const primary = TOOL_ALIASES[lower] ?? lower;
  if (['str_replace_editor', 'str_replace', 'edit'].includes(primary)) return 'edit';
  if (['create_file', 'file_write', 'write'].includes(primary)) return 'write';
  if (['view_file', 'file_read', 'read'].includes(primary)) return 'read';
  if (['search', 'grep'].includes(primary)) return 'search';
  return primary;
}

// ============================================================================
// Rule Parser
// ============================================================================

/**
 * Parse a declarative rule string like "Bash(npm *)" or "Edit(src/**,!src/tests/**)" into structured form.
 * CC15: Supports multiple comma-separated patterns with negation.
 */
function parseRule(rule: string): ParsedRule {
  const match = rule.match(/^(\w+)\((.+)\)$/);
  const toolName = match?.[1];
  const argPattern = match?.[2];
  if (toolName !== undefined && argPattern !== undefined) {
    return { toolName, argPattern };
  }
  return { toolName: rule, argPattern: null };
}

/**
 * Convert a simple glob/wildcard pattern to a regex.
 * Only supports * (any chars) — not full glob.
 */
function patternToRegex(pattern: string): RegExp {
  // Defense-in-depth: a pathologically long pattern (e.g. injected via a compromised
  // .codebuddy/settings.json) could compile to an expensive regex. Cap the source length
  // and fail closed to a never-matching regex so the rule simply does not apply.
  if (pattern.length > 500) {
    logger.warn(
      `Declarative rule pattern too long (${pattern.length} chars > 500); refusing to compile — rule will not match`,
    );
    return /(?!)/;
  }
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '§DOUBLESTAR§')
    .replace(/\*/g, '[^]*')
    .replace(/§DOUBLESTAR§/g, '.*');
  return new RegExp('^' + escaped + '$');
}

/**
 * Extract the primary argument from tool input for matching.
 *
 * For Bash: the command string
 * For Edit/Write/Read: the file path
 * For Glob/Grep: the pattern or path
 */
function extractPrimaryArg(toolName: string, toolArgs: Record<string, unknown>): string | null {
  const name = normalizePermissionToolName(toolName);

  if (name === 'bash') {
    return (toolArgs.command as string) || (toolArgs.cmd as string) || null;
  }

  if (name === 'edit') {
    return (toolArgs.file_path as string) || (toolArgs.path as string) || null;
  }

  if (name === 'write') {
    return (toolArgs.file_path as string) || (toolArgs.path as string) || null;
  }

  if (name === 'read') {
    return (toolArgs.file_path as string) || (toolArgs.path as string) || null;
  }

  if (name === 'glob') {
    return (toolArgs.pattern as string) || null;
  }

  if (name === 'search') {
    return (toolArgs.path as string) || (toolArgs.pattern as string) || null;
  }

  if (name.includes('chrome') || name.includes('gui') || name.includes('computer')) {
    return (
      (toolArgs.url as string) ||
      (toolArgs.target as string) ||
      (toolArgs.app as string) ||
      (toolArgs.text as string) ||
      null
    );
  }

  // For other tools, try common arg names
  return (
    (toolArgs.url as string) ||
    (toolArgs.target as string) ||
    (toolArgs.app as string) ||
    (toolArgs.file_path as string) ||
    (toolArgs.path as string) ||
    (toolArgs.command as string) ||
    null
  );
}

interface BashCommandAnalysis {
  /** Top-level commands separated by shell control operators. */
  commands: string[];
  /** Commands nested in executable substitutions, used for strict deny matching. */
  nestedCommands: string[];
  /** Syntax that must never be auto-approved by a broad allow rule. */
  unsafeForAllow: boolean;
}

type ShellQuote = 'none' | 'single' | 'double' | 'backtick';

/** Find the closing parenthesis for a shell substitution starting at `openIndex`. */
function findClosingParen(input: string, openIndex: number): number {
  let depth = 0;
  let quote: ShellQuote = 'none';
  let escaped = false;

  for (let i = openIndex; i < input.length; i++) {
    const ch = input[i];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== 'single') {
      escaped = true;
      continue;
    }

    if (quote === 'single') {
      if (ch === "'") quote = 'none';
      continue;
    }
    if (quote === 'double') {
      if (ch === '"') quote = 'none';
      continue;
    }
    if (quote === 'backtick') {
      if (ch === '`') quote = 'none';
      continue;
    }

    if (ch === "'") {
      quote = 'single';
    } else if (ch === '"') {
      quote = 'double';
    } else if (ch === '`') {
      quote = 'backtick';
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }

  return -1;
}

function findClosingBacktick(input: string, openIndex: number): number {
  let escaped = false;
  for (let i = openIndex + 1; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '`') return i;
  }
  return -1;
}

/**
 * Analyze shell control operators without treating quoted text as executable.
 *
 * Command/process substitutions are deliberately never auto-approved: a rule
 * matching the visible outer command cannot describe the command executed by
 * the shell at runtime. Their contents are still collected so deny rules keep
 * strict precedence.
 */
function analyzeBashCommand(command: string, depth: number = 0): BashCommandAnalysis {
  if (depth > 8) {
    return { commands: [command.trim()].filter(Boolean), nestedCommands: [], unsafeForAllow: true };
  }

  const commands: string[] = [];
  const nestedCommands: string[] = [];
  let current = '';
  let quote: Exclude<ShellQuote, 'backtick'> = 'none';
  let escaped = false;
  let unsafeForAllow = false;
  let justSplit = false;

  const pushCurrent = (): void => {
    const segment = current.trim();
    if (segment) {
      commands.push(segment);
    } else {
      unsafeForAllow = true;
    }
    current = '';
    justSplit = true;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];

    if (escaped) {
      current += ch;
      escaped = false;
      justSplit = false;
      continue;
    }
    if (ch === '\\' && quote !== 'single') {
      current += ch;
      escaped = true;
      justSplit = false;
      continue;
    }

    if (quote === 'single') {
      current += ch;
      if (ch === "'") quote = 'none';
      justSplit = false;
      continue;
    }
    if (ch === "'" && quote === 'none') {
      quote = 'single';
      current += ch;
      justSplit = false;
      continue;
    }
    if (ch === '"') {
      quote = quote === 'double' ? 'none' : 'double';
      current += ch;
      justSplit = false;
      continue;
    }

    // Backticks execute even inside double quotes, but are literals in single quotes.
    if (ch === '`') {
      unsafeForAllow = true;
      const closing = findClosingBacktick(command, i);
      if (closing < 0) {
        current += command.slice(i);
        i = command.length;
        break;
      }
      const inner = analyzeBashCommand(command.slice(i + 1, closing), depth + 1);
      nestedCommands.push(...inner.commands, ...inner.nestedCommands);
      current += command.slice(i, closing + 1);
      i = closing;
      justSplit = false;
      continue;
    }

    const isCommandSubstitution = ch === '$' && next === '(';
    const isProcessSubstitution = quote === 'none' && (ch === '<' || ch === '>') && next === '(';
    if (isCommandSubstitution || isProcessSubstitution) {
      unsafeForAllow = true;
      const openIndex = i + 1;
      const closing = findClosingParen(command, openIndex);
      if (closing < 0) {
        current += command.slice(i);
        i = command.length;
        break;
      }
      const inner = analyzeBashCommand(command.slice(openIndex + 1, closing), depth + 1);
      nestedCommands.push(...inner.commands, ...inner.nestedCommands);
      current += command.slice(i, closing + 1);
      i = closing;
      justSplit = false;
      continue;
    }

    if (quote === 'none') {
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        pushCurrent();
        i++;
        continue;
      }
      if (ch === '|' || ch === ';' || ch === '\n' || (ch === '&' && next !== '>')) {
        pushCurrent();
        continue;
      }
      // Parenthesized groups and subshells need a richer policy than a prefix glob.
      if (ch === '(' || ch === ')' ||
          ((ch === '{' || ch === '}') && !current.trim())) {
        unsafeForAllow = true;
        pushCurrent();
        continue;
      }
    }

    current += ch;
    justSplit = false;
  }

  if (current.trim()) {
    commands.push(current.trim());
  } else if (justSplit) {
    unsafeForAllow = true;
  }
  if (quote !== 'none' || escaped || commands.length === 0) unsafeForAllow = true;

  return { commands, nestedCommands, unsafeForAllow };
}

/**
 * Every command a deny rule must see for `command`: the raw text, each
 * top-level command split on shell control operators, and the commands
 * nested in substitutions. Shared with the user deny guard
 * (`bash-allowlist/deny-guard.ts`) so both deny paths split identically.
 */
export function bashDenyCandidates(command: string): string[] {
  const analysis = analyzeBashCommand(command);
  const candidates = new Set([command, ...analysis.commands, ...analysis.nestedCommands]);
  // Remove wrappers for DENY matching only: never broaden an allow rule.
  // Quoted values stay together, including values assembled from quoted parts.
  const token = String.raw`(?:[^\s'"\\]|\\.|'[^']*'|"(?:\\.|[^"\\])*")+`;
  const assignment = new RegExp(String.raw`^[A-Za-z_][A-Za-z0-9_]*=(?:${token})?\s+`);
  const envOption = new RegExp(String.raw`^(?:-u|--unset|-C|--chdir)\s+${token}\s+`);
  for (const candidate of [...candidates]) {
    let stripped = candidate.trim();
    let previous: string;
    do {
      previous = stripped;
      stripped = stripped.replace(assignment, '');
    } while (stripped !== previous);
    if (/^env\s/.test(stripped)) {
      stripped = stripped.replace(/^env\s+/, '');
      do {
        previous = stripped;
        stripped = stripped.replace(assignment, '')
          .replace(/^(?:-i|--ignore-environment|--|-|--unset=\S+|--chdir=\S+)\s+/, '')
          .replace(envOption, '');
      } while (stripped !== previous);
    }
    if (stripped) candidates.add(stripped);
  }
  return [...candidates];
}

// ============================================================================
// Permission Checker
// ============================================================================

/** Cached permissions from settings */
let _permissionsCache: DeclarativePermissions | null = null;
let _permissionsCachePath: string | null = null;
/** mtime + size of the cached file: an edit during the session reloads it. */
let _permissionsCacheStamp: string | null = null;

/**
 * Clear cached permissions (for testing or reload).
 */
export function clearPermissionsCache(): void {
  _permissionsCache = null;
  _permissionsCachePath = null;
  _permissionsCacheStamp = null;
}

function settingsStamp(settingsPath: string): string {
  try {
    const entry = fs.lstatSync(settingsPath, { throwIfNoEntry: false });
    if (!entry) return 'absent';
    const stat = fs.statSync(settingsPath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'present-unreadable';
  }
}

/**
 * Load declarative permissions from settings.
 */
export function loadPermissions(projectRoot: string = process.cwd()): DeclarativePermissions {
  const settingsPath = path.join(projectRoot, '.codebuddy', 'settings.json');
  // The folder trust decision is part of the key: `buddy trust` takes effect at once.
  const stamp = `${settingsStamp(settingsPath)}:${isProjectConfigTrusted(projectRoot) ? 'trusted' : 'untrusted'}`;

  if (_permissionsCache && _permissionsCachePath === settingsPath && _permissionsCacheStamp === stamp) {
    return _permissionsCache;
  }

  let permissions: DeclarativePermissions = {};

  if (!stamp.startsWith('absent:')) {
    try {
      const raw = previewText(settingsPath);
      const settings = JSON.parse(raw);
      if (settings.permissions) {
        const allow: string[] = Array.isArray(settings.permissions.allow) ? settings.permissions.allow : [];
        permissions = {
          // `allow` widens the policy: honoured only for a trusted folder
          // (audit 2026-10-21, n° 1). `deny` only restricts and always applies.
          allow: allow.length > 0 && !allowProjectConfig(projectRoot, '.codebuddy/settings.json permissions.allow')
            ? []
            : allow,
          deny: Array.isArray(settings.permissions.deny) ? settings.permissions.deny : [],
        };
      }
    } catch (err) {
      // Every allow AND deny rule of the file is ignored: say so visibly
      // (once per version of the file, thanks to the stamped cache).
      logger.warn(`Declarative permissions in ${settingsPath} could not be read; its allow/deny rules are ignored: ${err}`);
    }
  }

  _permissionsCache = permissions;
  _permissionsCachePath = settingsPath;
  _permissionsCacheStamp = stamp;
  return permissions;
}

/**
 * Check a single rule against a tool call.
 */
function matchesRule(
  rule: string,
  toolName: string,
  primaryArg: string | null,
  projectRoot: string,
  options: { canonicalPath?: boolean } = {},
): boolean {
  const parsed = parseRule(rule);

  if (normalizePermissionToolName(parsed.toolName) !== normalizePermissionToolName(toolName)) {
    return false;
  }

  // No arg pattern = match all invocations of this tool
  if (parsed.argPattern === null) return true;

  // Need a primary arg to match against
  if (primaryArg === null) return false;

  // CC15: Check if pattern contains path-like patterns (with /, ~, or //)
  const isPathTool = ['edit', 'write', 'read', 'glob', 'search'].includes(
    normalizePermissionToolName(toolName),
  );

  if (isPathTool && (parsed.argPattern.includes('/') || parsed.argPattern.startsWith('~') || parsed.argPattern.includes('**'))) {
    // Parse comma-separated patterns with potential negation
    const patterns = parsed.argPattern.split(',').map(p => p.trim());
    // Resolve path prefixes (~/, //, /)
    const resolvedPatterns = patterns.map(p => {
      const isNeg = p.startsWith('!');
      const raw = isNeg ? p.slice(1) : p;
      const resolved = resolvePathPattern(raw, projectRoot);
      return isNeg ? `!${resolved}` : resolved;
    });

    if (options.canonicalPath) {
      // The argument resolved against the project root (`./x`, `src/../x`,
      // an absolute path all become one spelling) and every pattern made
      // absolute the same way (no prefix = relative to the project root).
      const toPosix = (value: string): string => value.replace(/\\/g, '/');
      const canonicalArg = toPosix(path.resolve(projectRoot, primaryArg));
      const absolutePatterns = resolvedPatterns.map((p) => {
        const isNeg = p.startsWith('!');
        const raw = isNeg ? p.slice(1) : p;
        const absolute = path.isAbsolute(raw) || /^[A-Za-z]:\//.test(raw)
          ? raw
          : `${toPosix(projectRoot).replace(/\/+$/, '')}/${raw}`;
        return isNeg ? `!${absolute}` : absolute;
      });
      return matchGlobPatterns(canonicalArg, absolutePatterns);
    }

    // Normalize the primary arg for comparison
    const normalizedArg = primaryArg.replace(/\\/g, '/');
    return matchGlobPatterns(normalizedArg, resolvedPatterns);
  }

  // Fallback: simple wildcard matching for bash commands etc.
  const regex = patternToRegex(parsed.argPattern);
  return regex.test(primaryArg);
}

/**
 * Check declarative permission for a tool call.
 *
 * @param toolName - The tool being called (e.g. "Bash", "Edit")
 * @param toolArgs - The tool's arguments
 * @param projectRoot - Project root directory
 * @returns 'allow' if explicitly allowed, 'deny' if explicitly denied, 'ask' if no rule matches
 */
export function checkDeclarativePermission(
  toolName: string,
  toolArgs: Record<string, unknown>,
  projectRoot: string = process.cwd(),
): PermissionDecision {
  return explainDeclarativePermission(toolName, toolArgs, projectRoot).decision;
}

export function explainDeclarativePermission(
  toolName: string,
  toolArgs: Record<string, unknown>,
  projectRoot: string = process.cwd(),
): DeclarativePermissionExplanation {
  const permissions = loadPermissions(projectRoot);
  return explainDeclarativePermissionFromPermissions(toolName, toolArgs, permissions, projectRoot);
}

export function explainDeclarativePermissionFromPermissions(
  toolName: string,
  toolArgs: Record<string, unknown>,
  permissions: DeclarativePermissions,
  projectRoot: string = process.cwd(),
): DeclarativePermissionExplanation {
  const primaryArg = extractPrimaryArg(toolName, toolArgs);

  // Bash control operators are evaluated command by command. Deny rules are
  // checked against the raw command too, so parsing can never weaken a deny.
  if (normalizePermissionToolName(toolName) === 'bash' && primaryArg) {
    const analysis = analyzeBashCommand(primaryArg);
    const denyCandidates = bashDenyCandidates(primaryArg);

    for (const candidate of [...new Set(denyCandidates)]) {
      const deniedBy = findMatchingRule(permissions.deny, toolName, candidate, projectRoot);
      if (deniedBy) {
        logger.debug(`Declarative deny: Bash command blocked by "${candidate}"`);
        return { decision: 'deny', matchedRule: deniedBy };
      }
    }

    if (analysis.unsafeForAllow) return { decision: 'ask' };

    let matchedRule: string | undefined;
    for (const command of analysis.commands) {
      const allowedBy = findMatchingRule(permissions.allow, toolName, command, projectRoot);
      if (!allowedBy) return { decision: 'ask' };
      matchedRule ||= allowedBy;
    }
    return matchedRule ? { decision: 'allow', matchedRule } : { decision: 'ask' };
  }

  return explainSingleCommand(toolName, primaryArg, permissions, projectRoot);
}

function findMatchingRule(
  rules: string[] | undefined,
  toolName: string,
  primaryArg: string | null,
  projectRoot: string,
): string | undefined {
  return rules?.find((rule) => matchesRule(rule, toolName, primaryArg, projectRoot));
}

function explainSingleCommand(
  toolName: string,
  primaryArg: string | null,
  permissions: DeclarativePermissions,
  projectRoot: string,
): DeclarativePermissionExplanation {
  // Deny rules take precedence. A path deny also matches the canonical form of
  // the path, so `./x`, `src/../x` or the absolute path cannot slip past it.
  if (permissions.deny) {
    for (const rule of permissions.deny) {
      if (
        matchesRule(rule, toolName, primaryArg, projectRoot)
        || matchesRule(rule, toolName, primaryArg, projectRoot, { canonicalPath: true })
      ) {
        logger.debug(`Declarative deny: ${toolName} matched rule "${rule}"`);
        return { decision: 'deny', matchedRule: rule };
      }
    }
  }

  // Then check allow rules. A path allow must match both the raw spelling and
  // the canonical form, so `src/../package.json` is not covered by `src/**`.
  if (permissions.allow) {
    for (const rule of permissions.allow) {
      if (
        matchesRule(rule, toolName, primaryArg, projectRoot)
        && matchesRule(rule, toolName, primaryArg, projectRoot, { canonicalPath: true })
      ) {
        logger.debug(`Declarative allow: ${toolName} matched rule "${rule}"`);
        return { decision: 'allow', matchedRule: rule };
      }
    }
  }

  // No matching rule
  return { decision: 'ask' };
}

/**
 * Convenience: check if a tool call should skip confirmation.
 */
export function shouldAutoApprove(
  toolName: string,
  toolArgs: Record<string, unknown>,
  projectRoot?: string,
): boolean {
  return checkDeclarativePermission(toolName, toolArgs, projectRoot) === 'allow';
}

/**
 * Convenience: check if a tool call should be blocked.
 */
export function shouldBlock(
  toolName: string,
  toolArgs: Record<string, unknown>,
  projectRoot?: string,
): boolean {
  return checkDeclarativePermission(toolName, toolArgs, projectRoot) === 'deny';
}
