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
import { bashDenyCandidates } from '../declarative-rules.js';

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

/**
 * Check a command against the user's deny rules. Called from the shared
 * command validator — must stay synchronous and cheap.
 */
export function checkUserDenyRules(
  command: string,
  cwd: string = process.cwd(),
): DenyRuleVerdict {
  const patterns = loadDenyPatterns();
  if (patterns.length === 0) return { denied: false };
  const canonicalCwd = path.resolve(cwd);
  const candidates = bashDenyCandidates(command);
  for (const pattern of patterns) {
    if (pattern.cwd && path.resolve(pattern.cwd) !== canonicalCwd) continue;
    if (candidates.some((candidate) => matchApprovalPattern(candidate, pattern))) {
      return { denied: true, pattern: pattern.pattern, description: pattern.description };
    }
  }
  return { denied: false };
}
