/**
 * systemd notification adapter for CODEBUDDY_SERVICE_RELIABILITY.
 *
 * Node has no AF_UNIX datagram socket, so the adapter runs the `systemd-notify`
 * binary through `execFile` (never a shell). Two choices matter:
 *
 * - **No `--no-block`.** systemd-notify then waits for the manager to process the
 *   message (barrier). Without it, the short-lived helper may exit before systemd
 *   reads the datagram, and the manager can no longer attribute it to the unit.
 * - **No `--pid`.** The helper is a child of the service's main process, so the
 *   generated unit uses `NotifyAccess=all` (see service-installer.ts). Sending
 *   `MAINPID=` would let any helper move the unit's main PID.
 *
 * The absence of `NOTIFY_SOCKET` or of the binary is an explicit refusal of the
 * reliable mode ({@link SystemdNotifier.assertAvailable}), never a silent no-op.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Error raised when the reliable mode cannot talk to systemd. */
export class ServiceReliabilityRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServiceReliabilityRefusedError';
  }
}

export interface NotifySender {
  send(fields: string[]): Promise<void>;
  assertAvailable(): Promise<void>;
}

export type NotifyRunner = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number },
) => Promise<unknown>;

const defaultRunner: NotifyRunner = (file, args, options) => execFileAsync(file, args, options);

export class SystemdNotifier implements NotifySender {
  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly binary = 'systemd-notify',
    private readonly run: NotifyRunner = defaultRunner,
  ) {}

  /** Refuse the reliable mode explicitly when systemd notifications are impossible. */
  async assertAvailable(): Promise<void> {
    if (!this.env.NOTIFY_SOCKET) {
      throw new ServiceReliabilityRefusedError(
        'CODEBUDDY_SERVICE_RELIABILITY refused: NOTIFY_SOCKET is not set (run under a systemd Type=notify unit)',
      );
    }
    await probeNotifyBinary(this.env, this.binary, this.run);
  }

  async send(fields: string[]): Promise<void> {
    if (!this.env.NOTIFY_SOCKET) {
      throw new ServiceReliabilityRefusedError('NOTIFY_SOCKET is required for service reliability');
    }
    try {
      await this.run(this.binary, fields, { env: this.env, timeout: 5000 });
    } catch (error) {
      throw new Error(`systemd-notify failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Refuse explicitly when the notification binary cannot run. Usable without a
 * NOTIFY_SOCKET (e.g. by the installer before it writes a Type=notify unit).
 */
export async function probeNotifyBinary(
  env: NodeJS.ProcessEnv = process.env,
  binary = 'systemd-notify',
  run: NotifyRunner = defaultRunner,
): Promise<void> {
  try {
    // Probe without the socket: systemd 255 tools send EXIT_STATUS= on exit
    // when NOTIFY_SOCKET is inherited (measured with the datagram test double).
    await run(binary, ['--version'], { env: stripNotifyEnv(env), timeout: 5000 });
  } catch (error) {
    throw new ServiceReliabilityRefusedError(
      `CODEBUDDY_SERVICE_RELIABILITY refused: ${binary} is unavailable (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/**
 * Heartbeat period from systemd's `WATCHDOG_USEC` (half the deadline, as
 * sd_watchdog_enabled(3) recommends). `undefined` when no watchdog applies to
 * this process (unset, invalid, or `WATCHDOG_PID` names another process).
 */
export function watchdogIntervalMs(env: NodeJS.ProcessEnv = process.env, pid = process.pid): number | undefined {
  const usec = Number(env.WATCHDOG_USEC);
  if (!Number.isFinite(usec) || usec <= 0) return undefined;
  if (env.WATCHDOG_PID && Number(env.WATCHDOG_PID) !== pid) return undefined;
  return Math.max(1, Math.floor(usec / 2000));
}

/**
 * Child environment without the notification channel: with `NotifyAccess=all`,
 * a child that kept NOTIFY_SOCKET could send WATCHDOG=1 and hide a frozen main
 * process.
 */
export function stripNotifyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const rest = { ...env };
  for (const key of NOTIFY_ENV_KEYS) delete rest[key];
  return rest;
}

/** Variables through which systemd hands a process its notification channel. */
export const NOTIFY_ENV_KEYS = ['NOTIFY_SOCKET', 'WATCHDOG_USEC', 'WATCHDOG_PID'] as const;
