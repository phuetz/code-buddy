/** Failure reported only over the daemon's private parent/child IPC channel. */
export type DaemonStartupFailureReason = 'private-storage' | 'restart-loop' | 'other';

export async function reportDaemonStartupFailure(reason: DaemonStartupFailureReason, diagnostic?: string): Promise<void> {
  if (process.env.CODEBUDDY_DAEMON !== 'true' || !process.connected || !process.send) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1000);
    try {
      process.send!({ type: 'codebuddy-daemon-startup-failed', reason, ...(diagnostic ? { diagnostic } : {}) }, () => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}
