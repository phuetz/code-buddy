/**
 * Opt-in session retention (`CODEBUDDY_SESSION_RETENTION_DAYS`). Unset keeps
 * every saved session, as before. Set to a whole number of days, each start
 * deletes the saved sessions last used longer ago than that — after the
 * session being resumed is selected, so `--continue` never loses it.
 *
 * @module persistence/session-retention
 */

import type { SessionStore } from './session-store.js';
import { logger } from '../utils/logger.js';

let warnedInvalid = false;

/** Retention in days, or null when unset or invalid (nothing is deleted). */
export function getSessionRetentionDays(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.CODEBUDDY_SESSION_RETENTION_DAYS?.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw) && Number(raw) >= 1) return Number(raw);
  if (!warnedInvalid) {
    warnedInvalid = true;
    logger.warn(`CODEBUDDY_SESSION_RETENTION_DAYS=${JSON.stringify(raw)} ignored: expected a whole number of days ≥ 1; no session deleted.`);
  }
  return null;
}

/** Apply the configured retention once; never throws. */
export async function applySessionRetention(
  store: Pick<SessionStore, 'pruneSessionsOlderThan' | 'isEphemeral'>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const days = getSessionRetentionDays(env);
  if (days === null || store.isEphemeral()) return [];
  try {
    const pruned = await store.pruneSessionsOlderThan(days);
    if (pruned.length > 0) {
      logger.info(`Session retention: deleted ${pruned.length} session(s) unused for more than ${days} day(s).`);
    }
    return pruned;
  } catch (error) {
    logger.warn('Session retention failed; sessions kept', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
