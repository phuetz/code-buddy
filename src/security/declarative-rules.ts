import { tokenizeSimple } from './bash-parser.js';
import { analyzeShellCommand, projectRoots, refusalWords, refusedByRule, type CommandAnalysis } from './command-analysis.js';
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
import { restrictionPath } from './path-comparison.js';
import { createPathLookup, matchesPathPattern, patternPath, relativeInsideRoot } from './protected-project-paths.js';
import { expandBraces, globToRegex, matchGlob, matchGlobPatterns, resolvePathPattern } from '../utils/glob-utils.js';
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

/** Raw spellings remain denial candidates. Normalization never grants permission. */
export function bashDenyCandidates(command: string, analysis = analyzeShellCommand(command)): string[] {
  const candidates = new Set(analysis.variants);
  for (const { raw } of analysis.commands) candidates.add(raw);
  for (const group of [analysis.commands, refusalWords(analysis)]) {
    for (const { name, args, operands, verbIndex } of group) {
      candidates.add([name, ...args].join(' ')).add([name, ...operands].join(' '));
      if (verbIndex) candidates.add([name, ...args.slice(verbIndex)].join(' '));
    }
  }
  return [...candidates];
}

// ============================================================================
// Permission Checker
// ============================================================================

/** Permissions by settings file. The stamp (mtime + size) reloads a file edited during the session. */
const permissionsCache = new Map<string, { stamp: string; permissions: DeclarativePermissions }>();

/**
 * Clear cached permissions (for testing or reload).
 */
export function clearPermissionsCache(): void {
  permissionsCache.clear();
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

  const cached = permissionsCache.get(settingsPath);
  if (cached?.stamp === stamp) return cached.permissions;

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

  permissionsCache.set(settingsPath, { stamp, permissions });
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
  deny = false,
  lookup = createPathLookup(),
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

  if (!isPathTool) return patternToRegex(parsed.argPattern).test(primaryArg);

  const pattern = patternPath(parsed.argPattern);
  const glob = (value: string) => value.includes('/') || value.startsWith('~') || value.includes('**');
  // Preserve both original refusal checks, including the old // prefix
  // convention. In particular a raw UNC name must reach the resolver intact.
  if (deny) {
    const posix = (value: string) => value.replace(/\\/g, '/');
    if (glob(parsed.argPattern)) {
      const map = (convert: (value: string) => string) => parsed.argPattern!.split(',').map(p => {
        const name = p.trim();
        return name.startsWith('!') ? '!' + convert(name.slice(1)) : convert(name);
      });
      const resolve = (name: string) => resolvePathPattern(name, projectRoot);
      if (matchGlobPatterns(primaryArg, map(resolve))) return true;
      const absolute = map(name => {
        const value = resolve(name);
        return path.isAbsolute(value) || /^[A-Za-z]:\//.test(value)
          ? value : posix(projectRoot).replace(/\/+$/, '') + '/' + value;
      });
      if (matchGlobPatterns(path.resolve(projectRoot, primaryArg), absolute)) return true;
    } else {
      const original = patternToRegex(parsed.argPattern);
      if (original.test(primaryArg) || original.test(posix(path.relative(projectRoot, path.resolve(projectRoot, primaryArg))))) return true;
    }
  }
  if (glob(pattern)) {
    const patterns = parsed.argPattern.split(',').map(p => p.trim()).map(p => {
      const negative = p.startsWith('!');
      const name = negative ? p.slice(1) : p;
      const value = path.sep === '\\' && name.startsWith('\\\\')
        ? name : resolvePathPattern(patternPath(name), projectRoot);
      return (negative ? '!' : '') + value;
    });
    const raw = patternPath(primaryArg);
    const applies = (rule: string, restricts: boolean) => {
      const matches = (file: string, glob: string) => {
        const value = restricts ? restrictionPath(patternPath(file)).key : patternPath(file);
        const source = restricts ? restrictionPath(patternPath(glob)).key : patternPath(glob);
        // Retain legacy exclusions too. Only a restriction can also interpret
        // a POSIX backslash as a separator.
        return (restricts && matchGlob(value, source)) ||
          expandBraces(source).some(p => globToRegex(p).test(value));
      };
      const direct = matches(raw, rule);
      if (restricts && direct) return true;
      if (!restricts && !direct && !deny) return false;
      return matchesPathPattern(primaryArg, rule, projectRoot, restricts, matches, lookup);
    };
    return patterns.some(p => !p.startsWith('!') && applies(p, deny)) &&
      !patterns.some(p => p.startsWith('!') && applies(p.slice(1), !deny));
  }

  // Simple names refer to the project root. Keep the original wildcard
  // grammar (including its length limit) and never fold shell arguments.
  const test = patternToRegex(deny ? restrictionPath(pattern).key : pattern);
  const matches = (file: string) => test.test(deny ? restrictionPath(patternPath(file)).key : patternPath(file));
  const raw = matches(primaryArg);
  const target = path.resolve(projectRoot, primaryArg);
  if (deny && (raw || matches(path.relative(projectRoot, target)))) return true;
  if (!deny && !raw) return false;
  const root = lookup.canonical(projectRoot);
  const real = lookup.canonical(target);
  if (!root || !real) return false;
  if (!deny && !pattern.includes('*')) {
    return matchesPathPattern(target, pattern, projectRoot, false, (file, rule) => file === rule, lookup);
  }
  const relative = deny ? restrictionPath(real).relativeTo(root) : relativeInsideRoot(root, real);
  if (relative !== null && matches(relative)) return true;
  // A short literal in the rule may itself name an existing root file.
  return deny && !pattern.includes('*') && matchesPathPattern(target, pattern, projectRoot, true,
    (file, rule) => restrictionPath(file).key === restrictionPath(rule).key, lookup);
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
  parsed?: CommandAnalysis,
): PermissionDecision {
  return explainDeclarativePermission(toolName, toolArgs, projectRoot, parsed).decision;
}

export function explainDeclarativePermission(
  toolName: string,
  toolArgs: Record<string, unknown>,
  projectRoot: string = process.cwd(),
  parsed?: CommandAnalysis,
): DeclarativePermissionExplanation {
  // The refusals of a project hold in each of its folders, from the folder that declares them.
  if (normalizePermissionToolName(toolName) === 'bash') {
    for (const root of projectRoots(projectRoot).slice(1)) {
      const { deny } = loadPermissions(root);
      const refusal = deny?.length && explainDeclarativePermissionFromPermissions(toolName, toolArgs, { deny }, root,
        parsed ?? analyzeShellCommand(extractPrimaryArg(toolName, toolArgs) ?? '', projectRoot));
      if (refusal && refusal.decision === 'deny') return refusal;
    }
  }
  const permissions = loadPermissions(projectRoot);
  return explainDeclarativePermissionFromPermissions(toolName, toolArgs, permissions, projectRoot, parsed);
}

export function explainDeclarativePermissionFromPermissions(
  toolName: string,
  toolArgs: Record<string, unknown>,
  permissions: DeclarativePermissions,
  projectRoot: string = process.cwd(),
  parsed?: CommandAnalysis,
): DeclarativePermissionExplanation {
  const primaryArg = extractPrimaryArg(toolName, toolArgs);

  // Bash control operators are evaluated command by command. Deny rules are
  // checked against the raw command too, so parsing can never weaken a deny.
  if (normalizePermissionToolName(toolName) === 'bash' && primaryArg) {
    const analysis = parsed ?? analyzeShellCommand(primaryArg, projectRoot);
    const denyCandidates = permissions.deny?.length ? bashDenyCandidates(primaryArg, analysis) : [];

    for (const rule of permissions.deny ?? []) {
      const { toolName: tool, argPattern } = parseRule(rule);
      if (normalizePermissionToolName(tool) !== 'bash') continue;
      if (!argPattern || denyCandidates.some(candidate => matchesRule(rule, toolName, candidate, projectRoot)) ||
          refusedByRule(tokenizeSimple(argPattern), analysis, false, [projectRoot])) return { decision: 'deny', matchedRule: rule };
    }

    if (analysis.unsafeForAllow || analysis.commands.some(c => c.isSubshell) || analysis.warnings.some(w => w !== 'Unknown command form')) return { decision: 'ask' };

    let matchedRule: string | undefined;
    for (const { raw: command } of analysis.commands) {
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
  const lookup = createPathLookup();
  // Deny rules take precedence. A path deny also matches the canonical form of
  // the path, so `./x`, `src/../x` or the absolute path cannot slip past it.
  if (permissions.deny) {
    for (const rule of permissions.deny) {
      if (matchesRule(rule, toolName, primaryArg, projectRoot, true, lookup)) {
        logger.debug(`Declarative deny: ${toolName} matched rule "${rule}"`);
        return { decision: 'deny', matchedRule: rule };
      }
    }
  }

  // Then check allow rules. A path allow must match both the raw spelling and
  // the canonical form, so `src/../package.json` is not covered by `src/**`.
  if (permissions.allow) {
    for (const rule of permissions.allow) {
      if (matchesRule(rule, toolName, primaryArg, projectRoot, false, lookup)) {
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
