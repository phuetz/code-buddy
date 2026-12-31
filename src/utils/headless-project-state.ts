/**
 * A one-shot `buddy -p` run leaves nothing in the user's project besides what
 * the task asked for (banc Hermes 20/10, lot 3 : 281 fichiers `.codebuddy/`
 * sur 32 essais, Hermes 0). Derived state — tool-result recovery copies,
 * learning retrospectives, session metrics, end-of-session handoff and
 * lesson/memory candidates — stays in memory for the process instead.
 *
 * Sessions (`--continue`) and user memory live in HOME and are unaffected.
 * `CODEBUDDY_HEADLESS_PROJECT_STATE=true` restores the project writes.
 */
export function isHeadlessProjectStateSuspended(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CODEBUDDY_HEADLESS_ONESHOT !== 'true') return false;
  const optIn = env.CODEBUDDY_HEADLESS_PROJECT_STATE?.trim().toLowerCase();
  return !(optIn === 'true' || optIn === '1' || optIn === 'on');
}

/** Additional learning paths must not open project memory on shared or transient runs. */
export async function canUseProjectLearning(cwd: string): Promise<boolean> {
  if (isHeadlessProjectStateSuspended()) return false;
  try {
    const { isProjectConfigTrusted } = await import('../security/project-trust.js');
    if (!isProjectConfigTrusted(cwd)) return false;
    const { getSessionStore } = await import('../persistence/session-store.js');
    return !getSessionStore().isEphemeral();
  } catch {
    return false;
  }
}
