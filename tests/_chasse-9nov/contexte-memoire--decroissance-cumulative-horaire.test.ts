/**
 * Chasse aux bogues du 2026-11-09 — zone contexte-memoire.
 *
 * Défaut affirmé : `EnhancedMemory.applyDecay()` (src/memory/enhanced-memory.ts)
 * soustrait `decayRate × joursDepuisDernierAccès` — la perte TOTALE depuis le
 * dernier accès — d'une importance déjà diminuée par les passages précédents.
 * Le minuteur horaire (setInterval 3 600 000 ms) relance la fonction : la perte
 * se cumule (N × decayRate × jours) et une décision finit supprimée (forget).
 *
 * Ce test affirme le comportement CORRECT : neuf passages horaires sur une
 * décision non consultée depuis 10 jours laissent une importance d'environ
 * initiale − 0,01 × (10 + h/24), et la mémoire est conservée.
 *
 * Le câblage est réel : on récupère le rappel que `initialize()` confie à
 * `setInterval` avec la période d'une heure, et on l'appelle (il renvoie la
 * promesse d'applyDecay). Seule l'horloge `Date` est simulée ; stockage JSON
 * réel dans un dossier jetable, sans SQLite ni embeddings ni réseau.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EnhancedMemory, type MemoryEntry } from '../../src/memory/enhanced-memory.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DECAY_RATE = 0.01; // valeur par défaut de DEFAULT_CONFIG

describe('EnhancedMemory — décroissance horaire', () => {
  let memory: EnhancedMemory | null = null;
  let dataDir: string | null = null;

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (memory) {
      memory.dispose();
      await memory.flush();
      memory = null;
    }
    removeTmpDir(dataDir);
    dataDir = null;
  });

  it('ne cumule pas la perte d’un passage à l’autre : une décision vieille de 10 jours survit à 9 passages horaires', async () => {
    const start = new Date('2026-11-09T08:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);

    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    dataDir = makeTmpDir('chasse-decroissance-', path.join(os.tmpdir()));
    memory = new EnhancedMemory({
      dataDir,
      useSQLite: false,
      embeddingEnabled: false,
    });
    await memory.whenReady();

    const hourly = setIntervalSpy.mock.calls.find(([, delay]) => delay === HOUR_MS);
    expect(hourly, 'initialize() doit armer un minuteur horaire').toBeDefined();
    const tick = hourly![0] as () => Promise<void>;

    const stored = await memory.store({
      type: 'decision',
      content: 'We decided to use PostgreSQL for the main store because of JSONB.',
    });
    const internals = memory as unknown as { memories: Map<string, MemoryEntry> };
    const entry = internals.memories.get(stored.id)!;
    const initialImportance = entry.importance;
    const lastAccess = start.getTime() - 10 * DAY_MS;
    entry.lastAccessedAt = new Date(lastAccess);

    const observed: Array<number | 'supprimée'> = [];
    const expected: number[] = [];
    for (let hour = 1; hour <= 9; hour++) {
      const now = start.getTime() + hour * HOUR_MS;
      vi.setSystemTime(now);
      await tick();
      const current = internals.memories.get(stored.id);
      observed.push(current ? Number(current.importance.toFixed(3)) : 'supprimée');
      // Linéaire en l'âge : initiale − decayRate × jours depuis le dernier accès.
      expected.push(Number((initialImportance - DECAY_RATE * ((now - lastAccess) / DAY_MS)).toFixed(3)));
    }

    expect(observed).toEqual(expected.map((value) => expect.closeTo(value, 2)));
  });
});
