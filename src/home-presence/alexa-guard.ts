/**
 * Alexa guard — while a spoken series with Alexa may be running, nothing is
 * said on the speakers (our voice would talk over Alexa and into the BRIO
 * microphone the series listens with).
 *
 * The harness has no explicit marker today: a series is a running
 * `dialoguer.py` (a configured local directory). Two signals:
 *  1. a lock file (`~/.codebuddy/alexa-serie.lock`, or
 *     CODEBUDDY_ALEXA_SERIES_LOCK) — the clean signal, but `dialoguer.py` does
 *     not create it yet (the user's call: that script is not ours to modify);
 *  2. a process whose command line names `dialoguer.py` (read-only /proc scan).
 * A probe that cannot look fails closed: "a series may be running".
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface AlexaSeriesStatus {
  active: boolean;
  why: 'aucun_signal' | 'verrou' | 'dialoguer_py' | 'sonde_en_erreur';
}

export type AlexaSeriesProbe = () => AlexaSeriesStatus;

export interface AlexaSeriesProbeOptions {
  lockPath?: string;
  procDir?: string;
  scriptName?: string;
}

export function defaultAlexaLockPath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.CODEBUDDY_ALEXA_SERIES_LOCK?.trim() || join(homedir(), '.codebuddy', 'alexa-serie.lock')
  );
}

export function createAlexaSeriesProbe(options: AlexaSeriesProbeOptions = {}): AlexaSeriesProbe {
  const lockPath = options.lockPath ?? defaultAlexaLockPath();
  const procDir = options.procDir ?? '/proc';
  const scriptName = options.scriptName ?? 'dialoguer.py';
  return () => {
    if (existsSync(lockPath)) return { active: true, why: 'verrou' };
    if (process.platform !== 'linux' && procDir === '/proc') {
      // No /proc to scan: only the lock can tell, and it is absent.
      return { active: false, why: 'aucun_signal' };
    }
    let pids: string[];
    try {
      pids = readdirSync(procDir).filter((n) => /^\d+$/.test(n));
    } catch {
      return { active: true, why: 'sonde_en_erreur' };
    }
    for (const pid of pids) {
      let cmdline: string;
      try {
        cmdline = readFileSync(join(procDir, pid, 'cmdline'), 'utf8');
      } catch {
        continue; // process ended or not ours to read
      }
      if (cmdline.split('\0').some((arg) => arg === scriptName || arg.endsWith(`/${scriptName}`))) {
        return { active: true, why: 'dialoguer_py' };
      }
    }
    return { active: false, why: 'aucun_signal' };
  };
}
