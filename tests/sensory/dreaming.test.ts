import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  consolidate,
  runDreamingPass,
  promoteSalientDream,
  resolveRelativeDates,
  detectMemoryContradiction,
  archiveContradictedMemories,
  listArchivedContradictions,
  detectRecurringLessonProposals,
  listLessonProposals,
} from '../../src/sensory/dreaming.js';
import { handleMemory } from '../../src/commands/handlers/memory-handlers.js';
import { getSensoryMemory } from '../../src/sensory/sensory-memory.js';
import { getMemoryManager, resetMemoryManagerForTests } from '../../src/memory/persistent-memory.js';
import type { Perception } from '../../src/sensory/reactions.js';
import { logger } from '../../src/utils/logger.js';

describe('dreaming — consolidation', () => {
  it('consolidates a window (counts, salient, avg load, span on receivedAt)', () => {
    const window: Perception[] = [
      { modality: 'vital', kind: 'heartbeat', salience: 5, receivedAt: 1000, tsMs: 99, payload: { load1: 0.4 } },
      { modality: 'vital', kind: 'heartbeat', salience: 5, receivedAt: 1200, tsMs: 88, payload: { load1: 0.6 } },
      { modality: 'audio', kind: 'speech_start', salience: 200, receivedAt: 1100, tsMs: 7, payload: {} },
    ];
    const d = consolidate(window, 9999);
    expect(d.total).toBe(3);
    expect(d.byKind['vital/heartbeat']).toBe(2);
    expect(d.byKind['audio/speech_start']).toBe(1);
    expect(d.salient).toHaveLength(1); // only speech is salient
    expect(d.salient[0]!.kind).toBe('speech_start');
    expect(d.avgLoad).toBeCloseTo(0.5);
    // Window from the consistent ingest clock (receivedAt), not the mixed tsMs.
    expect(d.windowStartMs).toBe(1000);
    expect(d.windowEndMs).toBe(1200);
  });

  it('a dreaming pass drains short-term memory, writes a dream, and promotes a salient dream', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-'));
    const mem = getSensoryMemory();
    mem.push({ modality: 'vital', kind: 'heartbeat', salience: 5, receivedAt: 1, payload: { load1: 0.3 } });
    mem.push({ modality: 'audio', kind: 'speech_end', salience: 200, receivedAt: 2 });

    let promotedSalient: number | null = null;
    const summary = await runDreamingPass({
      cwd: tmp,
      now: 123,
      promote: async (s) => {
        promotedSalient = s.salient.length;
      },
    });
    expect(summary).not.toBeNull();
    expect(summary!.total).toBe(2);
    expect(mem.size()).toBe(0); // drained
    expect(promotedSalient).toBe(1); // salient → promotion invoked

    const journal = await readFile(path.join(tmp, '.codebuddy', 'companion', 'dreams.jsonl'), 'utf8');
    expect(journal).toContain('"total":2');
    expect(await runDreamingPass({ cwd: tmp, promote: async () => {} })).toBeNull();
  });

  it('does NOT promote a non-salient dream', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-'));
    getSensoryMemory().push({ modality: 'vital', kind: 'heartbeat', salience: 5, receivedAt: 1, payload: { load1: 0.2 } });
    let promoted = false;
    await runDreamingPass({
      cwd: tmp,
      promote: async () => {
        promoted = true;
      },
    });
    expect(promoted).toBe(false); // no salient events → no promotion
  });

  it('fails closed instead of growing the journal when rotation cannot complete', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-rotation-'));
    const dir = path.join(tmp, '.codebuddy', 'companion');
    const journal = path.join(dir, 'dreams.jsonl');
    const oversized = 'x'.repeat(512 * 1024 + 1);
    await mkdir(dir, { recursive: true });
    await writeFile(journal, oversized, 'utf8');
    await mkdir(`${journal}.1`); // rename(file, directory) fails deterministically
    getSensoryMemory().drain();
    getSensoryMemory().push({ modality: 'vital', kind: 'heartbeat', receivedAt: 1 });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    try {
      await runDreamingPass({ cwd: tmp, promote: async () => {} });

      expect((await stat(journal)).size).toBe(Buffer.byteLength(oversized));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[dreaming] could not persist dream:'));
    } finally {
      warn.mockRestore();
    }
  });
});

describe('dreaming — promotion to long-term memory', () => {
  afterEach(() => resetMemoryManagerForTests());

  it('preserves scene details in journal and recalled memory across bounded recent dreams', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-detail-'));
    const manager = getMemoryManager({
      projectMemoryPath: path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
      userMemoryPath: path.join(tmp, 'user-memory.md'),
    });
    getSensoryMemory().drain();
    getSensoryMemory().push({ modality: 'vision', kind: 'scene_described', salience: 200, payload: { description: 'une lampe bleue dans une nouvelle pièce' } });
    await runDreamingPass({ cwd: tmp, now: 2000 });
    const journal = await readFile(path.join(tmp, '.codebuddy', 'companion', 'dreams.jsonl'), 'utf8');
    const memory = await readFile(path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'), 'utf8');
    expect(journal).toContain('une lampe bleue dans une nouvelle pièce');
    expect(memory).toContain('une lampe bleue dans une nouvelle pièce');
    expect(manager.getContextForPrompt()).toContain('une lampe bleue dans une nouvelle pièce');
    await promoteSalientDream(consolidate([{ modality: 'audio', kind: 'speech', salience: 200, payload: { text: 'deuxième souvenir' } }], 2001));
    expect(manager.getContextForPrompt()).toContain('une lampe bleue dans une nouvelle pièce');
    expect(manager.getContextForPrompt()).toContain('deuxième souvenir');
    for (let i = 0; i < 5; i++) {
      await promoteSalientDream(consolidate([{ modality: 'audio', kind: 'speech', salience: 200, payload: { text: `souvenir ${i}` } }], 3000 + i));
    }
    expect(manager.getContextForPrompt()).not.toContain('une lampe bleue dans une nouvelle pièce');
    expect(manager.getContextForPrompt()).not.toContain('deuxième souvenir');
    expect(manager.getContextForPrompt()).toContain('souvenir 0');
    expect(manager.getContextForPrompt()).toContain('souvenir 4');
    resetMemoryManagerForTests();
    const reloaded = getMemoryManager({ projectMemoryPath: path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'), userMemoryPath: path.join(tmp, 'user-memory.md') });
    await reloaded.initialize();
    expect(reloaded.getContextForPrompt()).toContain('souvenir 4');
    expect(consolidate([{ modality: 'vision', kind: 'scene_described', salience: 200, payload: { description: 'x'.repeat(250) } }], 1).salient[0]?.detail).toHaveLength(200);
  });

  it('keeps the newest dream under project memory pressure', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-budget-'));
    const manager = getMemoryManager({ projectMemoryPath: path.join(tmp, 'memory.md'), userMemoryPath: path.join(tmp, 'user.md') });
    await manager.initialize();
    await manager.remember('other', 'y'.repeat(1300));
    for (let i = 0; i < 5; i++) await promoteSalientDream(consolidate([{ modality: 'vision', kind: 'scene_described', salience: 200, payload: { description: `souvenir-${i} ` + 'z'.repeat(185) } }], 1000 + i));
    const value = manager.recall('dream:recent', 'project') ?? '';
    expect(value).toContain('souvenir-4');
    expect(value).not.toContain('souvenir-0');
    expect(manager.getMemoryUsage('project').used).toBeLessThanOrEqual(2200);
  });

  it('promotes a salient dream under a stable key (single entry, no growth)', async () => {
    resetMemoryManagerForTests();
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dreammem-'));
    getMemoryManager({
      projectMemoryPath: path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
      userMemoryPath: path.join(tmp, 'user-memory.md'),
    });

    const summary = consolidate([{ modality: 'audio', kind: 'speech_start', salience: 200, receivedAt: 1 }], 1);
    await promoteSalientDream(summary);
    await promoteSalientDream(summary); // repeat → stable key updates, not a 2nd entry

    const file = await readFile(path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'), 'utf8');
    expect(file).toContain('dream:recent');
    expect(file.match(/dream:recent/g)!.length).toBe(1); // exactly one entry
  });
});

describe('dreaming — Amélioration 1 : dates absolues (FR et EN, horloge injectée)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetMemoryManagerForTests();
  });

  it('convertit les dates relatives en FR et en EN à partir de l horodatage injecté (fonction pure)', () => {
    // Horloge injectée : 2026-11-02T10:00:00Z
    const anchorMs = Date.parse('2026-11-02T10:00:00Z');

    const frText =
      "J'ai vu le client hier, on se retrouve aujourd'hui, le train part demain, livraison après-demain, test dans 5 jours et bilan la semaine prochaine (vu aussi la semaine dernière, il y a 4 jours et avant-hier).";
    const resolvedFr = resolveRelativeDates(frText, anchorMs);
    expect(resolvedFr).toContain('2026-11-01'); // hier
    expect(resolvedFr).toContain('2026-11-02'); // aujourd'hui
    expect(resolvedFr).toContain('2026-11-03'); // demain
    expect(resolvedFr).toContain('2026-11-04'); // après-demain
    expect(resolvedFr).toContain('2026-11-07'); // dans 5 jours
    expect(resolvedFr).toContain('2026-11-09'); // la semaine prochaine
    expect(resolvedFr).toContain('2026-10-26'); // la semaine dernière
    expect(resolvedFr).toContain('2026-10-29'); // il y a 4 jours
    expect(resolvedFr).toContain('2026-10-31'); // avant-hier

    const enText =
      'We met yesterday, review is today, release is tomorrow, audit the day after tomorrow, check in 5 days, and retro next week (started last week, 4 days ago, and the day before yesterday).';
    const resolvedEn = resolveRelativeDates(enText, anchorMs);
    expect(resolvedEn).toContain('2026-11-01'); // yesterday
    expect(resolvedEn).toContain('2026-11-02'); // today
    expect(resolvedEn).toContain('2026-11-03'); // tomorrow
    expect(resolvedEn).toContain('2026-11-04'); // the day after tomorrow
    expect(resolvedEn).toContain('2026-11-07'); // in 5 days
    expect(resolvedEn).toContain('2026-11-09'); // next week
    expect(resolvedEn).toContain('2026-10-26'); // last week
    expect(resolvedEn).toContain('2026-10-29'); // 4 days ago
    expect(resolvedEn).toContain('2026-10-31'); // the day before yesterday

    // Idempotence : relancer sur un texte déjà résolu ne duplique pas la date
    expect(resolveRelativeDates(resolvedFr, anchorMs)).toBe(resolvedFr);
    expect(resolveRelativeDates(resolvedEn, anchorMs)).toBe(resolvedEn);

    // Calendrier local près de minuit en France (2026-11-02 à 00h30 CET = 2026-11-01T23:30:00Z)
    const nearMidnightParisMs = Date.parse('2026-11-02T00:30:00+01:00');
    expect(resolveRelativeDates('Rendez-vous demain matin', nearMidnightParisMs, { timeZone: 'Europe/Paris' })).toContain(
      '2026-11-03',
    );
  });

  it('ancre les dates relatives de chaque perception sur son propre horodatage lors de consolidate quand CODEBUDDY_DREAM_CURATION=true', () => {
    vi.stubEnv('CODEBUDDY_DREAM_CURATION', 'true');
    const p1Ts = Date.parse('2026-10-31T18:00:00Z');
    const p2Ts = Date.parse('2026-11-02T08:00:00Z');
    const summary = consolidate(
      [
        {
          modality: 'audio',
          kind: 'speech',
          salience: 200,
          receivedAt: p1Ts,
          payload: { text: 'Rendez-vous demain matin à 9h' },
        },
        {
          modality: 'audio',
          kind: 'speech',
          salience: 200,
          receivedAt: p2Ts,
          payload: { text: 'Deployment tomorrow afternoon and review next week' },
        },
      ],
      Date.parse('2026-11-02T12:00:00Z'),
    );

    expect(summary.salient[0]?.detail).toContain('2026-11-01'); // demain par rapport au 2026-10-31
    expect(summary.salient[1]?.detail).toContain('2026-11-03'); // tomorrow par rapport au 2026-11-02
    expect(summary.salient[1]?.detail).toContain('2026-11-09'); // next week par rapport au 2026-11-02
  });
});

describe('dreaming — Amélioration 2 : contradictions archivées, jamais effacées + restauration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetMemoryManagerForTests();
  });

  it('détecte deux souvenirs contradictoires sur le même sujet, garde le plus récent et archive l ancien dans un fichier daté avec la raison', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-contra-'));
    const now = Date.parse('2026-11-02T14:00:00Z');

    const check = detectMemoryContradiction(
      {
        key: 'alerte:ecran-secondaire',
        value: "Toujours afficher les alertes sur l'écran secondaire",
        updatedAtMs: 1_000,
      },
      {
        key: 'alerte:ecran-secondaire-2',
        value: "Finalement ne plus afficher les alertes sur l'écran secondaire",
        updatedAtMs: 2_000,
      },
    );
    expect(check.contradicted).toBe(true);
    expect(check.reason).toBeTruthy();

    const result = await archiveContradictedMemories(
      [
        {
          key: 'alerte:ecran-secondaire',
          value: "Toujours afficher les alertes sur l'écran secondaire",
          updatedAtMs: 1_000,
          category: 'context',
          tags: ['alerte'],
        },
        {
          key: 'alerte:ecran-secondaire-2',
          value: "Finalement ne plus afficher les alertes sur l'écran secondaire",
          updatedAtMs: 2_000,
          category: 'context',
          tags: ['alerte'],
        },
        {
          key: 'train:horaire',
          value: 'Départ du train à 08h00',
          updatedAtMs: 1_500,
          category: 'context',
        },
      ],
      { cwd: tmp, now },
    );

    // Le plus récent gagne, le souvenir sans rapport reste intact
    expect(result.kept).toHaveLength(2);
    expect(result.kept.map((m) => m.key)).toEqual(['train:horaire', 'alerte:ecran-secondaire-2']);
    expect(result.archived).toHaveLength(1);
    expect(result.archived[0]!.key).toBe('alerte:ecran-secondaire');
    expect(result.archived[0]!.archivedValue).toContain("Toujours afficher les alertes");
    expect(result.archived[0]!.winningValue).toContain('Finalement ne plus afficher');
    expect(result.archived[0]!.reason).toContain('Contradiction');
    expect(result.archivePath).toContain('contradictions-archive-2026-11-02.json');

    // Vérifier le fichier d'archive daté sur disque
    const onDisk = JSON.parse(await readFile(result.archivePath!, 'utf8')) as unknown[];
    expect(onDisk).toHaveLength(1);
  });

  it('archive automatiquement un souvenir contredit dans PersistentMemoryManager lors de runDreamingPass et permet sa restauration', async () => {
    vi.stubEnv('CODEBUDDY_DREAM_CURATION', 'true');
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-contra-restore-'));
    const manager = getMemoryManager({
      projectMemoryPath: path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
      userMemoryPath: path.join(tmp, 'user-memory.md'),
    });
    await manager.initialize();

    await manager.remember('pref:ecran-secondaire', "Activer les notifications sur l'écran secondaire", {
      scope: 'project',
      category: 'context',
      tags: ['ecran'],
    });
    // Forcer un horodatage plus ancien sur le premier souvenir
    await new Promise((r) => setTimeout(r, 15));
    await manager.remember('pref:ecran-secondaire-maj', "Ne jamais activer les notifications sur l'écran secondaire", {
      scope: 'project',
      category: 'context',
      tags: ['ecran'],
    });

    getSensoryMemory().drain();
    getSensoryMemory().push({
      modality: 'vital',
      kind: 'heartbeat',
      salience: 10,
      receivedAt: Date.parse('2026-11-02T15:00:00Z'),
      payload: { load1: 0.2 },
    });

    await runDreamingPass({ cwd: tmp, now: Date.parse('2026-11-02T15:00:00Z') });

    // Le plus récent est conservé, l'ancien est archivé
    expect(manager.recall('pref:ecran-secondaire-maj', 'project')).toContain('Ne jamais activer');
    expect(manager.recall('pref:ecran-secondaire', 'project')).toBeNull();

    const archivedList = await listArchivedContradictions({ cwd: tmp });
    expect(archivedList).toHaveLength(1);
    expect(archivedList[0]!.key).toBe('pref:ecran-secondaire');
    expect(archivedList[0]!.reason).toBeTruthy();

    // Restauration réversible via handleMemory (/memory restore) et fonction directe
    const viaSlash = await handleMemory(['restore', 'pref:ecran-secondaire'], { cwd: tmp });
    expect(viaSlash.handled).toBe(true);
    expect(manager.recall('pref:ecran-secondaire', 'project')).toBe(
      "Activer les notifications sur l'écran secondaire",
    );
    expect(await listArchivedContradictions({ cwd: tmp })).toHaveLength(0);
  });

  it("n'efface pas de souvenirs distincts non contradictoires lors d'un appel serveur runDreamingPass() sans argument (faux positifs café / thème)", async () => {
    vi.stubEnv('CODEBUDDY_DREAM_CURATION', 'true');
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-no-false-pos-'));
    const prevCwd = process.cwd();
    process.chdir(tmp);
    try {
      const manager = getMemoryManager(
        {
          projectMemoryPath: path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
          userMemoryPath: path.join(tmp, 'user-memory.md'),
        },
        undefined,
        tmp,
      );
      await manager.initialize();

      await manager.remember('boisson', 'Le café sans sucre', {
        scope: 'project',
        category: 'context',
      });
      await new Promise((r) => setTimeout(r, 15));
      await manager.remember('horaire', 'Le café du matin', {
        scope: 'project',
        category: 'context',
      });
      await new Promise((r) => setTimeout(r, 15));
      await manager.remember('pref:theme', 'On garde le thème bleu du bureau', {
        scope: 'project',
        category: 'preferences',
      });
      await new Promise((r) => setTimeout(r, 15));
      await manager.remember('pref:accent', 'On passe le thème en rouge', {
        scope: 'project',
        category: 'preferences',
      });

      getSensoryMemory().drain();
      getSensoryMemory().push({
        modality: 'vital',
        kind: 'heartbeat',
        salience: 5,
        receivedAt: Date.parse('2026-11-02T12:00:00Z'),
        payload: { load1: 0.2 },
      });

      // Appel identique à src/server/index.ts:2007 (sans argument)
      const summary = await runDreamingPass();

      expect(manager.recall('boisson', 'project')).toBe('Le café sans sucre');
      expect(manager.recall('horaire', 'project')).toBe('Le café du matin');
      expect(manager.recall('pref:theme', 'project')).toBe('On garde le thème bleu du bureau');
      expect(manager.recall('pref:accent', 'project')).toBe('On passe le thème en rouge');
      expect(await listArchivedContradictions({ cwd: tmp })).toHaveLength(0);
      expect(summary?.sessionId).toBeTruthy();
    } finally {
      process.chdir(prevCwd);
    }
  });
});

describe('dreaming — Amélioration 3 : leçons récurrentes (sas en attente, promotion humaine uniquement)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetMemoryManagerForTests();
  });

  it('exige au moins 3 occurrences dans au moins 2 sessions distinctes et survit au-delà des 5 derniers rêves (slice(-5))', async () => {
    vi.stubEnv('CODEBUDDY_DREAM_CURATION', 'true');
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-lessons-'));
    const manager = getMemoryManager({
      projectMemoryPath: path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
      userMemoryPath: path.join(tmp, 'user-memory.md'),
    });
    await manager.initialize();
    getSensoryMemory().drain();

    // Test unitaire pur : 3 occurrences dans 1 seule session => rejeté ; 2 occurrences dans 2 sessions => rejeté
    const onlyOneSession = detectRecurringLessonProposals([
      { text: "Correction : n'utilise jamais git add -A", sessionId: 'sess-1', timestampMs: 100 },
      { text: "Correction : n'utilise jamais git add -A", sessionId: 'sess-1', timestampMs: 200 },
      { text: "Correction : n'utilise jamais git add -A", sessionId: 'sess-1', timestampMs: 300 },
    ]);
    expect(onlyOneSession).toHaveLength(0);

    const onlyTwoOccurrences = detectRecurringLessonProposals([
      { text: "Correction : n'utilise jamais git add -A", sessionId: 'sess-1', timestampMs: 100 },
      { text: "Correction : n'utilise jamais git add -A", sessionId: 'sess-2', timestampMs: 200 },
    ]);
    expect(onlyTwoOccurrences).toHaveLength(0);

    // Simulation sur 8 fenêtres de rêve (> slice(-5)) :
    // Fenêtre 1 (sess-A) : correction récurrente #1
    // Fenêtres 2, 3, 4 (sess-A) : bruit ordinaire
    // Fenêtre 5 (sess-A) : correction récurrente #2
    // Fenêtres 6, 7 (sess-B) : bruit ordinaire (évince la fenêtre 1 de dream:recent qui est borné à 5 !)
    // Fenêtre 8 (sess-B) : correction récurrente #3 (3e occurrence, 2e session distincte)
    const schedule: Array<{ sessionId: string; text: string }> = [
      { sessionId: 'sess-A', text: "Correction : n'utilise jamais git add -A mais fichier par fichier" },
      { sessionId: 'sess-A', text: 'Observation normale du bureau 1' },
      { sessionId: 'sess-A', text: 'Observation normale du bureau 2' },
      { sessionId: 'sess-A', text: 'Observation normale du bureau 3' },
      { sessionId: 'sess-A', text: "Correction : n'utilise jamais git add -A mais fichier par fichier" },
      { sessionId: 'sess-B', text: 'Observation normale du bureau 4' },
      { sessionId: 'sess-B', text: 'Observation normale du bureau 5' },
      { sessionId: 'sess-B', text: "Correction : n'utilise jamais git add -A mais fichier par fichier" },
    ];

    for (let i = 0; i < schedule.length; i++) {
      const item = schedule[i]!;
      getSensoryMemory().push({
        modality: 'audio',
        kind: 'speech',
        salience: 200,
        receivedAt: 10_000 + i * 1_000,
        payload: { text: item.text, sessionId: item.sessionId },
      });
      await runDreamingPass({ cwd: tmp, now: 10_000 + i * 1_000, sessionId: item.sessionId });
    }

    // La proposition est déposée dans le sas en attente
    const pending = await listLessonProposals({ cwd: tmp, status: 'pending' });
    expect(pending).toHaveLength(1);
    expect(pending[0]!.occurrences).toBe(3);
    expect(pending[0]!.sessionIds).toEqual(['sess-A', 'sess-B']);
    expect(pending[0]!.lesson).toContain('git add -A');

    // Rien n'est promu automatiquement comme leçon durable dans CODEBUDDY_MEMORY.md
    expect(manager.recall(`lesson:${pending[0]!.id}`, 'project')).toBeNull();

    // Validation humaine explicite -> promotion en mémoire (via fonction ou /memory accept)
    const acceptRes = await handleMemory(['accept', pending[0]!.id], { cwd: tmp });
    expect(acceptRes.handled).toBe(true);
    expect(manager.recall(`lesson:${pending[0]!.id}`, 'project')).toContain('git add -A');
    expect(await listLessonProposals({ cwd: tmp, status: 'pending' })).toHaveLength(0);
  });

  it("dépose une proposition de leçon sur l'appel de production runDreamingPass() sans sessionId injecté", async () => {
    vi.stubEnv('CODEBUDDY_DREAM_CURATION', 'true');
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-lessons-server-'));
    const prevCwd = process.cwd();
    process.chdir(tmp);
    try {
      const manager = getMemoryManager(
        {
          projectMemoryPath: path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
          userMemoryPath: path.join(tmp, 'user-memory.md'),
        },
        undefined,
        tmp,
      );
      await manager.initialize();

      const correction = "Non, n'utilise jamais pkill global sur cette machine.";
      for (let i = 0; i < 3; i++) {
        getSensoryMemory().drain();
        getSensoryMemory().push({
          modality: 'audio',
          kind: 'speech',
          salience: 200,
          receivedAt: 20_000 + i * 1_000,
          payload: { text: correction },
        });
        const summary = await runDreamingPass();
        expect(summary?.sessionId).toBeTruthy();
      }

      const pending = await listLessonProposals({ cwd: tmp, status: 'pending' });
      expect(pending).toHaveLength(1);
      expect(pending[0]!.occurrences).toBe(3);
      expect(pending[0]!.sessionIds.length).toBeGreaterThanOrEqual(2);
      expect(pending[0]!.lesson).toContain('pkill global');
    } finally {
      process.chdir(prevCwd);
    }
  });
});

describe('dreaming — Preuve : CODEBUDDY_DREAM_CURATION absente (OFF par défaut) = octet pour octet identique', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetMemoryManagerForTests();
  });

  it('produit des sorties et des fichiers octet pour octet identiques quand la variable est absente', async () => {
    delete process.env.CODEBUDDY_DREAM_CURATION;
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dream-off-identical-'));
    const memoryPath = path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md');
    const manager = getMemoryManager({
      projectMemoryPath: memoryPath,
      userMemoryPath: path.join(tmp, 'user-memory.md'),
    });
    await manager.initialize();

    getSensoryMemory().drain();
    const perceptions: Perception[] = [
      {
        modality: 'audio',
        kind: 'speech',
        salience: 200,
        receivedAt: Date.parse('2026-11-02T10:00:00Z'),
        tsMs: 77,
        payload: { text: 'Rendez-vous demain matin à 9h', sessionId: 'sess-off' },
      },
      {
        modality: 'vital',
        kind: 'heartbeat',
        salience: 5,
        receivedAt: Date.parse('2026-11-02T10:01:00Z'),
        tsMs: 88,
        payload: { load1: 0.5 },
      },
    ];
    for (const p of perceptions) getSensoryMemory().push(p);

    const now = Date.parse('2026-11-02T10:05:00Z');
    const summary = await runDreamingPass({ cwd: tmp, now });

    // Format historique exact de DreamSummary (aucune date convertie, aucune clé ajoutée)
    const expectedSummary = {
      dreamedAt: now,
      windowStartMs: Date.parse('2026-11-02T10:00:00Z'),
      windowEndMs: Date.parse('2026-11-02T10:01:00Z'),
      total: 2,
      byKind: { 'audio/speech': 1, 'vital/heartbeat': 1 },
      salient: [
        {
          modality: 'audio',
          kind: 'speech',
          salience: 200,
          tsMs: 77,
          detail: 'Rendez-vous demain matin à 9h',
        },
      ],
      avgLoad: 0.5,
    };

    expect(JSON.stringify(summary)).toBe(JSON.stringify(expectedSummary));

    const journalBytes = await readFile(path.join(tmp, '.codebuddy', 'companion', 'dreams.jsonl'));
    const expectedJournalBytes = Buffer.from(`${JSON.stringify(expectedSummary)}\n`, 'utf8');
    expect(Buffer.compare(journalBytes, expectedJournalBytes)).toBe(0);

    expect(manager.recall('dream:recent', 'project')).toBe(
      `${now}: 2 events (audio/speech×1, vital/heartbeat×1); salient: audio/speech: Rendez-vous demain matin à 9h; avg load 0.5`,
    );
    expect(await listArchivedContradictions({ cwd: tmp })).toHaveLength(0);
    expect(await listLessonProposals({ cwd: tmp })).toHaveLength(0);
  });
});
