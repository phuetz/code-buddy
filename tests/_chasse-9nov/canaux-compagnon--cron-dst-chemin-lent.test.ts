/**
 * Chasse aux bugs 2026-11-09 — reproduction (zone canaux-compagnon).
 *
 * getNextCronTime applique la politique DST (trou de printemps -> premier
 * instant valide ; repli d'automne -> première occurrence seule) uniquement sur
 * le chemin rapide « quotidien libre ». Une expression qui contraint le jour de
 * semaine ou la date passe par la boucle minute par minute, qui saute le jour
 * du passage à l'heure d'été et rejoue l'heure répétée d'automne.
 *
 * Les témoins quotidiens (même heure, sans contrainte de jour) passent : ils
 * montrent la politique attendue, déjà testée dans
 * tests/scheduler/cron-timezone.test.ts.
 */
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronScheduler, type CronJob } from '../../src/scheduler/cron-scheduler.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('CronScheduler — politique DST hors chemin quotidien (Europe/Paris)', () => {
  let dir: string;

  beforeEach(() => {
    dir = makeTmpDir('cron-dst-chemin-lent-');
  });

  afterEach(() => {
    vi.useRealTimers();
    removeTestDir(dir);
  });

  function scheduler(): CronScheduler {
    const s = new CronScheduler({
      persistPath: path.join(dir, 'jobs.json'),
      historyPath: path.join(dir, 'runs'),
    });
    s.setTaskExecutor(async () => ({ ok: true }));
    return s;
  }

  async function nextRunFor(cron: string, nowIso: string): Promise<string | undefined> {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(nowIso));
    const job = await scheduler().addJob({
      name: cron,
      type: 'cron',
      schedule: { cron, timezone: 'Europe/Paris' },
      task: { type: 'message', message: 'dst' },
    });
    return job.nextRunAt?.toISOString();
  }

  /** Avance l'horloge de nextRunAt en nextRunAt et rend les instants exécutés avant `untilIso`. */
  async function runsUntil(cron: string, startIso: string, untilIso: string): Promise<string[]> {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(startIso));
    const s = scheduler();
    const job: CronJob = await s.addJob({
      name: cron,
      type: 'cron',
      schedule: { cron, timezone: 'Europe/Paris' },
      task: { type: 'message', message: 'dst' },
    });
    const until = new Date(untilIso).getTime();
    const ran: string[] = [];
    for (let guard = 0; guard < 20 && job.nextRunAt && job.nextRunAt.getTime() < until; guard++) {
      const at = job.nextRunAt;
      vi.setSystemTime(at);
      await (s as unknown as { tick(): Promise<void> }).tick();
      ran.push(at.toISOString());
    }
    return ran;
  }

  describe('printemps : 02:30 locale n\'existe pas le dimanche 29/03/2026', () => {
    it('témoin quotidien « 30 2 * * * » : premier instant valide après le trou', async () => {
      expect(await nextRunFor('30 2 * * *', '2026-03-28T12:00:00.000Z')).toBe('2026-03-29T01:00:00.000Z');
    });

    it('« 30 2 * * 0 » (dimanche) ne saute pas le dimanche du changement d\'heure', async () => {
      expect(await nextRunFor('30 2 * * 0', '2026-03-28T12:00:00.000Z')).toBe('2026-03-29T01:00:00.000Z');
    });

    it('« 30 2 29 3 * » (29 mars) ne saute pas un an entier', async () => {
      expect(await nextRunFor('30 2 29 3 *', '2026-03-28T12:00:00.000Z')).toBe('2026-03-29T01:00:00.000Z');
    });
  });

  it('ne rejoue pas les minutes du chemin dense pendant le repli', async () => {
    const ran = await runsUntil('* 2,3 * * 0', '2026-10-25T00:59:00.000Z', '2026-10-25T02:01:00.000Z');
    expect(ran).toEqual(['2026-10-25T02:00:00.000Z']);
  });

  describe('automne : 02:00-02:59 locales se répètent le dimanche 25/10/2026', () => {
    it('témoin quotidien « 0,30 2 * * * » : deux exécutions, première occurrence seule', async () => {
      const ran = await runsUntil('0,30 2 * * *', '2026-10-24T22:00:00.000Z', '2026-10-25T03:00:00.000Z');
      expect(ran).toEqual(['2026-10-25T00:00:00.000Z', '2026-10-25T00:30:00.000Z']);
    });

    it('« 0,30 2 * * 0 » (dimanche) ne rejoue pas l\'heure répétée', async () => {
      const ran = await runsUntil('0,30 2 * * 0', '2026-10-24T22:00:00.000Z', '2026-10-25T03:00:00.000Z');
      expect(ran).toEqual(['2026-10-25T00:00:00.000Z', '2026-10-25T00:30:00.000Z']);
    });
  });
});
