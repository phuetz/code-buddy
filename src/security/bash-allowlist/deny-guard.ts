/**
 * User deny-rule guard for bash commands (Hermes-parity: user-defined deny
 * rules block commands EVEN under YOLO).
 *
 * The allowlist store (`~/.codebuddy/exec-approvals.json`, managed via
 * stored as deny patterns) existed but was consulted nowhere on the real
 * execution path — deny patterns blocked nothing. This guard is the missing
 * consumer: a synchronous check wired into the SHARED command validator
 * (`src/tools/bash/command-validator.ts`), which both the buffered and the
 * streaming bash paths run unconditionally — YOLO skips confirmations, never
 * validation, so a user deny rule is a hard stop in every mode.
 *
 * Sync + fail-open by design: a missing/corrupt store must never break bash
 * (it only disables the extra guard); the file is re-read when its mtime
 * changes so file edits apply without a restart.
 */
import * as fs from 'fs';
import * as path from 'path';
import { getCodeBuddyHome } from '../../utils/codebuddy-home.js';
import { isMissingConfigFile } from '../../utils/config-file.js';
import { logger } from '../../utils/logger.js';
import { tokenizeSimple } from '../bash-parser.js';
import { analyzeShellCommand, refusedByRule } from '../command-analysis.js';
import { bashDenyCandidates } from '../declarative-rules.js';
import { realPathOf } from '../protected-project-paths.js';

import { matchApprovalPattern } from './pattern-matcher.js';
import type { ApprovalPattern } from './types.js';

export interface DenyRuleVerdict {
  denied: boolean;
  /** The matched pattern text (for the refusal message). */
  pattern?: string;
  /** The pattern's human description, when set. */
  description?: string;
}

let cache: { mtimeMs: number; patterns: ApprovalPattern[] } | null = null;
let warnedReadFailure = false;

function storePath(): string {
  return path.join(getCodeBuddyHome(), 'exec-approvals.json');
}

function loadDenyPatterns(): ApprovalPattern[] {
  const file = storePath();
  try {
    const stat = fs.statSync(file);
    if (cache && cache.mtimeMs === stat.mtimeMs) return cache.patterns;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { patterns?: ApprovalPattern[] };
    const patterns = (parsed.patterns ?? []).filter((p) => p.enabled && p.decision === 'deny');
    cache = { mtimeMs: stat.mtimeMs, patterns };
    warnedReadFailure = false;
    return patterns;
  } catch (error) {
    // No store / unreadable / invalid JSON → no user deny rules.
    if (!isMissingConfigFile(file, error) && !warnedReadFailure) {
      warnedReadFailure = true;
      logger.warn(`Failed to load command deny rules: ${error instanceof Error ? error.message : String(error)}`);
    }
    return [];
  }
}

/** Test hook: drop the mtime cache so the next check re-reads the store. */
export function resetDenyGuardCache(): void {
  cache = null;
  warnedReadFailure = false;
}

/** A folder as written and as it really is, Windows short names (RUNNER~1) included. */
function spellings(dir: string): string[] {
  const resolved = path.resolve(dir);
  try {
    return [...new Set([resolved, fs.realpathSync(resolved), realPathOf(resolved)])];
  } catch {
    return [resolved];
  }
}

function isWithin(dir: string, root: string): boolean {
  const relative = path.relative(root, dir);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Check a command against the user's deny rules. Called from the shared
 * command validator — must stay synchronous and cheap.
 */
export function checkUserDenyRules(
  command: string,
  cwd: string = process.cwd(),
  parsed = analyzeShellCommand(command, cwd),
): DenyRuleVerdict {
  const patterns = loadDenyPatterns();
  if (patterns.length === 0) return { denied: false };
  const here = [...new Set([cwd, ...parsed.uncertainDirs, ...parsed.commands.flatMap(c => [c.cwd, c.lexicalCwd])])].flatMap(spellings);
  const candidates = bashDenyCandidates(command, parsed);
  for (const pattern of patterns) {
    // A rule bound to a folder also holds in everything below it.
    if (pattern.cwd && !spellings(pattern.cwd).some((root) => here.some((dir) => isWithin(dir, root)))) continue;
    if (pattern.expiresAt && new Date() > new Date(pattern.expiresAt)) continue;
    if (candidates.some(candidate => matchApprovalPattern(candidate, pattern)) ||
        (pattern.type !== 'regex' &&
          refusedByRule(tokenizeSimple(pattern.pattern), parsed, pattern.type === 'prefix', pattern.cwd ? [pattern.cwd] : undefined))) {
      return { denied: true, pattern: pattern.pattern, description: pattern.description };
    }
  }
  return { denied: false };
}
