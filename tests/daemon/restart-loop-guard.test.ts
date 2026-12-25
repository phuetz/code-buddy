import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MAX_UNSTABLE_STARTS,
  DEFAULT_RESTART_WINDOW_MS,
  DEFAULT_STABLE_UPTIME_MS,
  RESTART_LOOP_EXIT_CODE,
  RestartLoopGuard,
  isRestartGuardEnabled,
} from '../../src/daemon/restart-loop-guard.js';
import { logger } from '../../src/utils/logger.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const MINUTE = 60_000;

describe('RestartLoopGuard', () => {
  let dir: string;
  let historyPath: string;
  let clock: number;
  const now = () => clock;
  const guard = (pid = 100) => new RestartLoopGuard({ historyPath, now, pid });

  beforeEach(() => {
    dir = makeTmpDir('restart-guard-');
    historyPath = path.join(dir, 'daemon', 'restart-history.json');
    clock = 1_000_000;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    removeTestDir(dir);
  });

  it('autorise 5 démarrages instables puis refuse le 6e avec 78', () => {
    for (let i = 0; i < 5; i += 1) {
      expect(guard(100 + i).check()).toEqual({ allowed: true, recentUnstableStarts: i });
      clock += 7_000;
    }
    expect(guard(200).check()).toEqual({
      allowed: false,
      exitCode: 78,
      reason: 'restart_loop_detected',
      recentUnstableStarts: 5,
      historyPath,
    });
    expect(RESTART_LOOP_EXIT_CODE).toBe(78);
  });

  it("un refus ne s'enregistre pas et la fenêtre expirée réautorise", () => {
    for (let i = 0; i < 5; i += 1) {
      guard(100 + i).check();
      clock += MINUTE;
    }
    expect(guard(200).check().allowed).toBe(false);
    expect(guard(201).check().allowed).toBe(false);
    // La plus ancienne entrée (t0) sort de la fenêtre de 10 min ; les refus n'ont rien ajouté.
    clock = 1_000_000 + DEFAULT_RESTART_WINDOW_MS;
    expect(guard(202).check()).toEqual({ allowed: true, recentUnstableStarts: 4 });
  });

  it('couvre la boucle lente que la limite systemd 60 s/5 laisse passer', () => {
    // Exécution qui meurt après 50 s, RestartSec=5, démarrage 10 s : période 65 s.
    const period = 50_000 + 5_000 + 10_000;
    const decisions = Array.from({ length: 6 }, (_, i) => {
      const decision = guard(300 + i).check();
      clock += period;
      return decision.allowed;
    });
    expect(decisions).toEqual([true, true, true, true, true, false]);
    // Invariant des valeurs par défaut : le 6e démarrage tombe dans la fenêtre.
    expect(DEFAULT_MAX_UNSTABLE_STARTS * (DEFAULT_STABLE_UPTIME_MS + 15_000)).toBeLessThan(
      DEFAULT_RESTART_WINDOW_MS
    );
  });

  it('remet le compteur à zéro après stableUptime', () => {
    vi.useFakeTimers();
    for (let i = 0; i < 4; i += 1) guard(100 + i).check();
    const stable = guard(104);
    expect(stable.check().allowed).toBe(true);
    stable.armStableTimer();
    vi.advanceTimersByTime(DEFAULT_STABLE_UPTIME_MS - 1);
    expect(JSON.parse(fs.readFileSync(historyPath, 'utf8')).starts).toHaveLength(5);
    vi.advanceTimersByTime(1);
    expect(JSON.parse(fs.readFileSync(historyPath, 'utf8')).starts).toEqual([]);
    expect(guard(105).check()).toEqual({ allowed: true, recentUnstableStarts: 0 });
  });

  it('un arrêt gracieux retire seulement son entrée et annule la remise à zéro', () => {
    vi.useFakeTimers();
    guard(100).check();
    const current = guard(101);
    current.check();
    current.armStableTimer();
    current.markGracefulStop();
    expect(JSON.parse(fs.readFileSync(historyPath, 'utf8')).starts).toEqual([
      { at: clock, pid: 100 },
    ]);
    vi.advanceTimersByTime(DEFAULT_STABLE_UPTIME_MS);
    expect(JSON.parse(fs.readFileSync(historyPath, 'utf8')).starts).toHaveLength(1);
  });

  it('ignore les entrées datées dans le futur (horloge reculée)', () => {
    for (let i = 0; i < 5; i += 1) guard(100 + i).check();
    clock -= 60 * MINUTE;
    expect(guard(200).check()).toEqual({ allowed: true, recentUnstableStarts: 0 });
  });

  it("écrit l'historique en 0600", () => {
    guard().check();
    if (process.platform !== 'win32') {
      expect(fs.statSync(historyPath).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(fs.readFileSync(historyPath, 'utf8'))).toEqual({
      version: 1,
      starts: [{ at: clock, pid: 100 }],
    });
  });

  it('fichier corrompu : démarre (fail-open), avertit et réécrit un historique sain', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    fs.mkdirSync(path.dirname(historyPath), { recursive: true });
    fs.writeFileSync(historyPath, '{"version":1,"starts":[{"at":"x"}]}');
    expect(guard().check()).toEqual({ allowed: true, recentUnstableStarts: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('corrupt'));
    expect(JSON.parse(fs.readFileSync(historyPath, 'utf8')).starts).toHaveLength(1);
  });

  it('écriture impossible : démarre quand même et avertit', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    // Un fichier à la place du dossier parent rend l'écriture impossible.
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, '');
    const blocked = new RestartLoopGuard({
      historyPath: path.join(blocker, 'restart-history.json'),
      now,
    });
    expect(blocked.check().allowed).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cannot write'));
  });

  it("ne s'active que sur CODEBUDDY_DAEMON_RESTART_GUARD=true", () => {
    expect(isRestartGuardEnabled({})).toBe(false);
    expect(isRestartGuardEnabled({ CODEBUDDY_DAEMON_RESTART_GUARD: '1' })).toBe(false);
    expect(isRestartGuardEnabled({ CODEBUDDY_DAEMON_RESTART_GUARD: 'true' })).toBe(true);
  });
});
