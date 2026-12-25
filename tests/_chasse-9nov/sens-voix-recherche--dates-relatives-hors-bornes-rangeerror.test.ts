/**
 * Chasse aux bugs 9/11 — zone sens-voix-recherche.
 *
 * Défaut affirmé : `formatCalendarIsoDate` (src/sensory/dreaming.ts) construit une
 * date sans borne ; « dans 999999999 jours » donne une Date invalide et
 * `toISOString()` lève RangeError. `runDreamingPass` a déjà vidé la mémoire courte
 * avant `consolidate`, donc toute la fenêtre de perceptions est perdue.
 *
 * Ce test affirme le comportement CORRECT : texte laissé tel quel (ou décalage
 * borné), consolidation menée à terme, rêve écrit.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, readFile } from 'fs/promises';
import os from 'os';
import path from 'path';

import { resolveRelativeDates, runDreamingPass } from '../../src/sensory/dreaming.js';
import { getSensoryMemory } from '../../src/sensory/sensory-memory.js';
import { getMemoryManager, resetMemoryManagerForTests } from '../../src/memory/persistent-memory.js';
import { removeTestDirAsync } from '../helpers/tmp.js';

describe('dreaming — dates relatives hors des bornes de Date', () => {
  let tmp: string | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    getSensoryMemory().drain();
    resetMemoryManagerForTests();
    await removeTestDirAsync(tmp);
    tmp = undefined;
  });

  it('resolveRelativeDates ne lève pas sur un décalage démesuré (FR, futur et passé)', () => {
    const anchor = Date.UTC(2026, 10, 9);
    expect(() => resolveRelativeDates('dans 999999999 jours', anchor)).not.toThrow();
    expect(() => resolveRelativeDates('il y a 300000000 jours', anchor)).not.toThrow();
  });

  it('runDreamingPass consolide la fenêtre déjà vidée malgré un « dans N jours » démesuré', async () => {
    vi.stubEnv('CODEBUDDY_DREAM_CURATION', 'true');
    tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-rangeerror-'));
    getMemoryManager({
      projectMemoryPath: path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
      userMemoryPath: path.join(tmp, 'user-memory.md'),
    });

    const memory = getSensoryMemory();
    memory.drain();
    memory.push({
      modality: 'audio',
      kind: 'speech',
      salience: 200,
      receivedAt: Date.UTC(2026, 10, 9),
      payload: { text: 'on se revoit dans 999999999 jours' },
    });
    memory.push({
      modality: 'vision',
      kind: 'scene_described',
      salience: 200,
      receivedAt: Date.UTC(2026, 10, 9) + 1000,
      payload: { description: 'une lampe bleue sur le bureau' },
    });

    const promote = vi.fn(async () => {});
    const pass = runDreamingPass({
      cwd: tmp,
      now: Date.UTC(2026, 10, 9) + 5000,
      promote,
      forgettingEnabled: false,
      reverieEnabled: false,
    });
    const outcome = await pass.then(
      (summary) => ({ rejected: null as string | null, total: summary?.total ?? null }),
      (err: unknown) => ({ rejected: String(err), total: null }),
    );

    // La fenêtre a été vidée dès l'entrée du passage : elle n'existe plus qu'ici.
    expect(memory.size()).toBe(0);
    expect(outcome).toEqual({ rejected: null, total: 2 });
    const journal = await readFile(path.join(tmp, '.codebuddy', 'companion', 'dreams.jsonl'), 'utf8');
    expect(journal).toContain('une lampe bleue sur le bureau');
    expect(journal).toContain('999999999 jours');
    expect(promote).toHaveBeenCalledTimes(1);
  });
});
