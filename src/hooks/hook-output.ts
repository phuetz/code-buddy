import type { HookResult, UserHookOutput } from './user-hooks.js';
import { logger } from '../utils/logger.js';

/** Global strictness cannot be disabled by a permissive handler. */
export function isStrictHook(handler?: { failClosed?: boolean }): boolean {
  return process.env.CODEBUDDY_HOOKS_STRICT === 'true' || handler?.failClosed === true;
}

/** Keep historical fail-open behavior unless strictness is explicitly enabled. */
export function hookFailure(strict: boolean, reason: string): HookResult {
  logger.warn(`[user-hooks] ${reason}`);
  return strict
    ? { allowed: false, feedback: `Hook strict mode refused action: ${reason}` }
    : { allowed: true };
}

/** Interpret successful transport output; explicit refusals win over any allow. */
export function interpretHookOutput(body: string, includeAllowFeedback = false, strict = isStrictHook()): HookResult {
  // Replacement characters and raw NUL indicate unreadable transport output.
  if (strict && (body.includes('\uFFFD') || body.includes('\0'))) {
    return hookFailure(true, 'sortie de hook illisible');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.trim());
  } catch {
    const looksLikeJson = strict ? /^\s*\{|\{\s*"/.test(body) : body.includes('{') || body.includes('[');
    if (looksLikeJson && (strict || /\b(block|deny)\b/i.test(body))) {
      return hookFailure(strict, 'JSON de hook non analysable'
        + (/\b(block|deny)\b/i.test(body) ? ' mentionnant block ou deny' : '')
        + (strict ? '' : ' ; décision ignorée'));
    }
    return { allowed: true };
  }

  const unknownDecision = (value: unknown): HookResult => ({
    allowed: false,
    feedback: `décision de hook inconnue : ${JSON.stringify(value)}`,
  });
  const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

  if (!isObject(parsed)) {
    return hookFailure(strict, 'racine JSON non objet ; sortie traitée comme du texte');
  }
  if ('hookSpecificOutput' in parsed && !isObject(parsed.hookSpecificOutput)) {
    return unknownDecision(parsed.hookSpecificOutput);
  }

  // Runtime JSON cannot be trusted to obey UserHookOutput's TypeScript unions.
  const candidates = [parsed.hookSpecificOutput, parsed].filter(isObject);
  for (const candidate of candidates) {
    for (const field of ['decision', 'permissionDecision'] as const) {
      if (!(field in candidate)) continue;
      const value = candidate[field];
      if (typeof value !== 'string') return unknownDecision(value);
      const normalized = String(value).trim().toLowerCase();
      const recognized = field === 'decision'
        ? ['block', 'allow', 'approve']
        : ['allow', 'deny', 'ask', 'defer'];
      if (!recognized.includes(normalized)) return unknownDecision(value);
      candidate[field] = normalized;
    }
  }

  for (const candidate of candidates) {
    if (candidate.blocked === true || (typeof candidate.action === 'string' && candidate.action.trim().toLowerCase() === 'deny')) {
      return { allowed: false, feedback: typeof candidate.reason === 'string' ? candidate.reason : 'Blocked by hook' };
    }
  }

  const output = parsed as UserHookOutput;
  const specific = output.hookSpecificOutput;
  const levels = [specific, output];
  const blocked = levels.find((candidate) => candidate?.decision === 'block');
  if (blocked) {
    return { allowed: false, feedback: blocked.reason ?? output.reason ?? body };
  }

  // Check both levels: an allow at one level must not hide a refusal at the other.
  const denied = levels.find((candidate) => candidate?.permissionDecision === 'deny');
  if (denied) {
    return {
      allowed: false,
      feedback: denied.permissionDecisionReason ?? denied.reason ?? output.reason ?? 'Blocked by hook',
    };
  }

  const asked = levels.find((candidate) => candidate?.permissionDecision === 'ask');
  if (asked) {
    // HookResult has no pending-approval state or confirmation channel. Fail closed;
    // falling through could auto-confirm via permission modes or session flags.
    const reason = asked.permissionDecisionReason ?? asked.reason ?? output.reason;
    return {
      allowed: false,
      feedback: 'Hook requires explicit approval (permissionDecision: ask)'
        + (reason ? `: ${reason}` : ''),
    };
  }

  return {
    allowed: true,
    updatedInput: specific?.updatedInput ?? output.updatedInput,
    additionalContext: specific?.additionalContext ?? output.additionalContext,
    ...(includeAllowFeedback ? { feedback: output.reason } : {}),
  };
}
