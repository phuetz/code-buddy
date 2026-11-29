/**
 * Garde contre les boucles de redémarrage du démon (T4.1, opt-in).
 *
 * Sous systemd (`Restart=on-failure`, `RestartSec=5`), un démon qui meurt peu
 * après son démarrage est relancé indéfiniment. La limite native
 * `StartLimitIntervalSec=60`/`StartLimitBurst=5` ne voit qu'une boucle dont la
 * période est inférieure à ~12 s. Cette garde compte, dans un historique
 * persistant, les démarrages qui ne sont pas devenus stables ; au-delà du seuil,
 * le démarrage suivant est refusé avec le code 78 (EX_CONFIG), que l'unité
 * déclare dans `RestartPreventExitStatus=78` : systemd cesse alors de relancer.
 *
 * Règles :
 * - chaque démarrage autorisé ajoute une entrée `{ at, pid }` ;
 * - un démarrage resté vivant `stableUptimeMs` vide l'historique (la
 *   configuration fonctionne, les échecs passés ne forment pas une boucle) ;
 * - un arrêt gracieux (SIGTERM, `systemctl stop`) retire sa propre entrée ;
 * - les entrées plus vieilles que `windowMs` (ou datées dans le futur) sont
 *   ignorées ;
 * - fichier illisible ou corrompu, écriture impossible : la garde s'efface
 *   (fail-open) et avertit, elle ne bloque jamais un démarrage sur sa propre
 *   panne.
 *
 * Invariant des valeurs par défaut : une boucle dont chaque exécution meurt
 * avant `stableUptimeMs` atteint son 6e démarrage en moins de
 * `maxUnstableStarts × (stableUptimeMs + RestartSec + démarrage)`
 * = 5 × (60 + 5 + 10) s = 375 s, sous la fenêtre de 600 s.
 */

import * as os from 'os';
import * as path from 'path';
import { readJsonAtomicSyncReadOnly, writeJsonAtomicSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';

/** EX_CONFIG (sysexits.h) : erreur de configuration, ne pas relancer. */
export const RESTART_LOOP_EXIT_CODE = 78;

export const DEFAULT_RESTART_WINDOW_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_UNSTABLE_STARTS = 5;
export const DEFAULT_STABLE_UPTIME_MS = 60 * 1000;

export interface RestartLoopGuardOptions {
  historyPath?: string;
  windowMs?: number;
  maxUnstableStarts?: number;
  stableUptimeMs?: number;
  now?: () => number;
  pid?: number;
}

interface RestartEntry {
  at: number;
  pid: number;
}

interface RestartHistory {
  version: 1;
  starts: RestartEntry[];
}

export type RestartDecision =
  | { allowed: true; recentUnstableStarts: number }
  | {
      allowed: false;
      exitCode: typeof RESTART_LOOP_EXIT_CODE;
      reason: 'restart_loop_detected';
      recentUnstableStarts: number;
      historyPath: string;
    };

export function isRestartGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEBUDDY_DAEMON_RESTART_GUARD === 'true';
}

export function defaultRestartHistoryPath(): string {
  return path.join(os.homedir(), '.codebuddy', 'daemon', 'restart-history.json');
}

function isRestartHistory(value: unknown): value is RestartHistory {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { version?: unknown; starts?: unknown };
  return (
    candidate.version === 1 &&
    Array.isArray(candidate.starts) &&
    candidate.starts.every(
      (entry: unknown) =>
        !!entry &&
        typeof entry === 'object' &&
        Number.isFinite((entry as RestartEntry).at) &&
        Number.isInteger((entry as RestartEntry).pid)
    )
  );
}

export class RestartLoopGuard {
  readonly historyPath: string;
  private readonly windowMs: number;
  private readonly maxUnstableStarts: number;
  private readonly stableUptimeMs: number;
  private readonly now: () => number;
  private readonly pid: number;
  private recordedAt: number | null = null;
  private stableTimer: NodeJS.Timeout | null = null;

  constructor(options: RestartLoopGuardOptions = {}) {
    this.historyPath = options.historyPath ?? defaultRestartHistoryPath();
    this.windowMs = options.windowMs ?? DEFAULT_RESTART_WINDOW_MS;
    this.maxUnstableStarts = options.maxUnstableStarts ?? DEFAULT_MAX_UNSTABLE_STARTS;
    this.stableUptimeMs = options.stableUptimeMs ?? DEFAULT_STABLE_UPTIME_MS;
    this.now = options.now ?? Date.now;
    this.pid = options.pid ?? process.pid;
  }

  /**
   * Décide si ce démarrage est autorisé. S'il l'est, il est enregistré ; un
   * refus n'est pas enregistré (il ne prolonge pas le blocage).
   */
  check(): RestartDecision {
    const now = this.now();
    const recent = this.readStarts().filter(
      (entry) => entry.at <= now && now - entry.at < this.windowMs
    );
    if (recent.length >= this.maxUnstableStarts) {
      this.writeStarts(recent);
      return {
        allowed: false,
        exitCode: RESTART_LOOP_EXIT_CODE,
        reason: 'restart_loop_detected',
        recentUnstableStarts: recent.length,
        historyPath: this.historyPath,
      };
    }
    this.recordedAt = now;
    this.writeStarts([...recent, { at: now, pid: this.pid }]);
    return { allowed: true, recentUnstableStarts: recent.length };
  }

  /** Démarrage resté vivant assez longtemps : l'historique est remis à zéro. */
  markStable(): void {
    this.cancelStableTimer();
    this.recordedAt = null;
    this.writeStarts([]);
  }

  /** Arrêt gracieux : ce démarrage n'était pas un crash, on retire son entrée. */
  markGracefulStop(): void {
    this.cancelStableTimer();
    if (this.recordedAt === null) return;
    const recordedAt = this.recordedAt;
    this.recordedAt = null;
    this.writeStarts(
      this.readStarts().filter((entry) => !(entry.at === recordedAt && entry.pid === this.pid))
    );
  }

  /** Arme la remise à zéro après `stableUptimeMs` ; ne retient pas le processus. */
  armStableTimer(): void {
    this.cancelStableTimer();
    this.stableTimer = setTimeout(() => this.markStable(), this.stableUptimeMs);
    this.stableTimer.unref();
  }

  get windowMinutes(): number {
    return Math.round(this.windowMs / 60000);
  }

  private cancelStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private readStarts(): RestartEntry[] {
    const outcome = readJsonAtomicSyncReadOnly<RestartHistory>(this.historyPath, isRestartHistory);
    if (outcome.status === 'ok') return outcome.value.starts;
    if (outcome.status !== 'missing') {
      logger.warn(
        `[restart-guard] history ${this.historyPath} is ${outcome.status}; starting from an empty history`
      );
    }
    return [];
  }

  private writeStarts(starts: RestartEntry[]): void {
    try {
      writeJsonAtomicSync(this.historyPath, { version: 1, starts } satisfies RestartHistory, {
        mode: 0o600,
      });
    } catch (error) {
      logger.warn(
        `[restart-guard] cannot write ${this.historyPath}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
