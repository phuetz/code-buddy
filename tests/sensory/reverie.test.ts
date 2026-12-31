import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createSeededRng,
  selectReveriePairs,
  validateReverieAssociation,
  runReveriePass,
  readReverieLeads,
  isReverieEnabled,
  type ReverieSource,
  type ReverieLlmProvider,
} from '../../src/sensory/reverie.js';
import { runDreamingPass } from '../../src/sensory/dreaming.js';
import { getSensoryMemory } from '../../src/sensory/sensory-memory.js';
import { getMemoryManager, resetMemoryManagerForTests } from '../../src/memory/persistent-memory.js';
import { CollectiveKnowledgeGraph } from '../../src/memory/collective-knowledge-graph.js';
import { logger } from '../../src/utils/logger.js';

const FIXTURE_SOURCES: ReverieSource[] = [
  {
    id: 'fact:collective:capteur-salon',
    origin: 'ckg',
    text: 'Le capteur optique du salon sature vers 18h face à la verrière ouest.',
  },
  {
    id: 'fact:collective:store-salon',
    origin: 'ckg',
    text: 'Le store motorisé du salon descend automatiquement quand la luminosité dépasse 80 pourcent.',
  },
  {
    id: 'memory:project:batterie-atelier',
    origin: 'memory',
    text: 'La batterie auxiliaire de l atelier passe en veille thermique sous 5 degrés.',
  },
  {
    id: 'fact:collective:chauffage-atelier',
    origin: 'ckg',
    text: 'Le radiateur soufflant de l atelier démarre uniquement sur créneau tarifaire creux.',
  },
  {
    id: 'fact:collective:pompe-jardin',
    origin: 'ckg',
    text: 'La pompe d arrosage du jardin se coupe dès que le pluviomètre détecte une averse.',
  },
];

describe('reverie — tirage déterministe de paires peu reliées partageant un concept', () => {
  it('tire des paires partageant au moins un concept mais non reliées directement, de façon déterministe selon la graine', () => {
    const pairsSeedA1 = selectReveriePairs(FIXTURE_SOURCES, { seed: 42, maxPairs: 2 });
    const pairsSeedA2 = selectReveriePairs(FIXTURE_SOURCES, { seed: 42, maxPairs: 2 });
    const pairsSeedB = selectReveriePairs(FIXTURE_SOURCES, { seed: 9999, maxPairs: 2 });

    expect(pairsSeedA1).toHaveLength(2);
    expect(pairsSeedA1).toEqual(pairsSeedA2);

    for (const pair of pairsSeedA1) {
      expect(pair.sourceA.id).not.toBe(pair.sourceB.id);
      expect(pair.sharedConcept.length).toBeGreaterThanOrEqual(4);
      expect(pair.similarity).toBeGreaterThan(0);
      expect(pair.similarity).toBeLessThanOrEqual(0.65);
    }

    // Avec deux graines différentes sur plusieurs paires éligibles, l'ordre ou le tirage diffère de manière reproductible
    const orderSeeds = [1, 2, 3, 4, 5, 6].map((seed) =>
      selectReveriePairs(FIXTURE_SOURCES, { seed, maxPairs: 1 })[0]?.sharedConcept,
    );
    expect(new Set(orderSeeds).size).toBeGreaterThan(1);
    expect(pairsSeedB).toEqual(selectReveriePairs(FIXTURE_SOURCES, { seed: 9999, maxPairs: 2 }));
  });

  it('exclut les paires déjà directement reliées dans le CKG et les quasi-doublons trop proches', () => {
    const linkedAndDuplicateSources: ReverieSource[] = [
      {
        id: 'fact:collective:noeud-a',
        origin: 'ckg',
        text: 'Le capteur optique du salon sature vers 18h face à la verrière.',
        linkedIds: ['fact:collective:noeud-b'],
      },
      {
        id: 'fact:collective:noeud-b',
        origin: 'ckg',
        text: 'Le store motorisé du salon descend quand la luminosité monte.',
      },
      {
        id: 'fact:collective:doublon-1',
        origin: 'ckg',
        text: 'Capteur optique salon verrière saturation luminosité soir.',
      },
      {
        id: 'fact:collective:doublon-2',
        origin: 'ckg',
        text: 'Capteur optique salon verrière saturation luminosité soir.',
      },
    ];

    const pairs = selectReveriePairs(linkedAndDuplicateSources, {
      seed: 7,
      maxPairs: 10,
      maxSimilarity: 0.65,
    });

    // noeud-a et noeud-b sont directement liés ; doublon-1 et doublon-2 sont identiques (sim = 1 > 0.65)
    expect(pairs.length).toBeGreaterThan(0);
    const pairKeys = pairs.map((p) => `${p.sourceA.id}<->${p.sourceB.id}`);
    expect(pairKeys).not.toContain('fact:collective:noeud-a<->fact:collective:noeud-b');
    expect(pairKeys).not.toContain('fact:collective:doublon-1<->fact:collective:doublon-2');
  });

  it('expose un générateur pseudo-aléatoire reproductible createSeededRng', () => {
    const rng1 = createSeededRng('graine-test-reverie');
    const rng2 = createSeededRng('graine-test-reverie');
    const seq1 = [rng1(), rng1(), rng1()];
    const seq2 = [rng2(), rng2(), rng2()];
    expect(seq1).toEqual(seq2);
  });
});

describe('reverie — garde anti-invention (sources citées et ancrage lexical)', () => {
  const sourceMap = new Map(FIXTURE_SOURCES.map((s) => [s.id, s]));

  it('accepte une association qui cite deux sources existantes et n utilise que des faits présents dans ces sources', () => {
    const verdict = validateReverieAssociation(
      {
        sourceIds: ['fact:collective:capteur-salon', 'fact:collective:store-salon'],
        sharedConcept: 'salon',
        lead:
          'Piste [fact:collective:capteur-salon, fact:collective:store-salon] (salon) : rapprocher capteur optique verrière et store motorisé selon luminosité.',
      },
      sourceMap,
    );

    expect(verdict.valid).toBe(true);
    expect(verdict.reason).toBeUndefined();
  });

  it('rejette une association qui ne cite pas deux sources existantes (source manquante, dupliquée ou inconnue)', () => {
    const onlyOne = validateReverieAssociation(
      {
        sourceIds: ['fact:collective:capteur-salon'],
        sharedConcept: 'salon',
        lead: 'Piste sur le capteur optique du salon et le store motorisé.',
      },
      sourceMap,
    );
    expect(onlyOne.valid).toBe(false);
    expect(onlyOne.reason).toBe('missing_sources');

    const duplicated = validateReverieAssociation(
      {
        sourceIds: ['fact:collective:capteur-salon', 'fact:collective:capteur-salon'],
        sharedConcept: 'salon',
        lead: 'Piste sur le capteur optique du salon.',
      },
      sourceMap,
    );
    expect(duplicated.valid).toBe(false);
    expect(duplicated.reason).toBe('duplicate_source');

    const unknownSource = validateReverieAssociation(
      {
        sourceIds: ['fact:collective:capteur-salon', 'fact:collective:source-inventee'],
        sharedConcept: 'salon',
        lead: 'Piste sur le capteur optique du salon et le store motorisé.',
      },
      sourceMap,
    );
    expect(unknownSource.valid).toBe(false);
    expect(unknownSource.reason).toBe('unknown_source');
  });

  it('rejette une association dont la phrase affirme un fait ou un nombre absent des deux sources', () => {
    const inventedFact = validateReverieAssociation(
      {
        sourceIds: ['fact:collective:capteur-salon', 'fact:collective:store-salon'],
        sharedConcept: 'salon',
        lead:
          'Piste [fact:collective:capteur-salon, fact:collective:store-salon] (salon) : installer un climatiseur sous la toiture pour refroidir le capteur optique.',
      },
      sourceMap,
    );

    expect(inventedFact.valid).toBe(false);
    expect(inventedFact.reason).toBe('ungrounded_claim');
    expect(inventedFact.ungroundedTerms).toEqual(
      expect.arrayContaining(['installer', 'climatiseur', 'toiture', 'refroidir']),
    );

    const inventedNumber = validateReverieAssociation(
      {
        sourceIds: ['fact:collective:capteur-salon', 'fact:collective:store-salon'],
        sharedConcept: 'salon',
        lead:
          'Piste [fact:collective:capteur-salon, fact:collective:store-salon] (salon) : rapprocher capteur optique à 22h et store motorisé à 45 pourcent.',
      },
      sourceMap,
    );

    expect(inventedNumber.valid).toBe(false);
    expect(inventedNumber.reason).toBe('ungrounded_claim');
    expect(inventedNumber.ungroundedTerms).toEqual(expect.arrayContaining(['22', '45']));
  });
});

describe('reverie — résolution de rôle, plafonds, sas atomique et non-promotion en mémoire', () => {
  let tmp: string;

  beforeEach(async () => {
    resetMemoryManagerForTests();
    getSensoryMemory().drain();
    tmp = await mkdtemp(path.join(os.tmpdir(), 'reverie-test-'));
  });

  afterEach(async () => {
    resetMemoryManagerForTests();
    getSensoryMemory().drain();
    delete process.env.CODEBUDDY_DREAM_REVERIE;
    delete process.env.CODEBUDDY_DREAM_ASSOCIATE;
    await rm(tmp, { recursive: true, force: true });
  });

  it('passe par resolveModelRole sans modèle en dur avec un faux fournisseur, garde les pistes valides dans le sas et rejette les inventions', async () => {
    const calls: Array<{ model: string; provider: string; role: string; sharedConcept: string }> = [];
    const fakeProvider: ReverieLlmProvider = vi.fn(async (req) => {
      calls.push({
        model: req.model,
        provider: req.provider,
        role: req.role,
        sharedConcept: req.sharedConcept,
      });
      if (req.sharedConcept === 'salon') {
        return {
          lead: `Piste [${req.sourceA.id}, ${req.sourceB.id}] (salon) : rapprocher capteur optique verrière et store motorisé selon luminosité.`,
          costUsd: 0.002,
        };
      }
      // Pour l'atelier, le faux modèle invente un groupe électrogène diesel absent des sources
      return {
        lead: `Piste [${req.sourceA.id}, ${req.sourceB.id}] (atelier) : démarrer un groupe électrogène diesel sur le parking.`,
        costUsd: 0.002,
      };
    });

    const memoryPath = path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md');
    const manager = getMemoryManager({
      projectMemoryPath: memoryPath,
      userMemoryPath: path.join(tmp, 'user-memory.md'),
    });
    await manager.initialize();

    const result = await runReveriePass({
      cwd: tmp,
      now: 1700000000000,
      seed: 42,
      sources: FIXTURE_SOURCES,
      maxAssociations: 3,
      maxCostUsd: 0.01,
      role: 'fast',
      env: { CODEBUDDY_MODEL: 'test-session' },
      llmProvider: fakeProvider,
    });

    expect(calls.length).toBe(2);
    expect(calls[0]!.role).toBe('fast');
    expect(calls[0]!.model.length).toBeGreaterThan(0);
    expect(calls[0]!.provider.length).toBeGreaterThan(0);

    // Seule l'association "salon" (ancrée) est retenue ; celle de l'atelier (inventée) est rejetée
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]!.sharedConcept).toBe('salon');
    expect(result.accepted[0]!.sourceIds).toEqual([
      'fact:collective:capteur-salon',
      'fact:collective:store-salon',
    ]);
    expect(result.accepted[0]!.status).toBe('pending');

    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]!.reason).toBe('ungrounded_claim');
    expect(result.rejected[0]!.ungroundedTerms).toEqual(
      expect.arrayContaining(['groupe', 'electrogene', 'diesel', 'parking']),
    );

    // Sas "pistes de rêverie" écrit atomiquement, en attente
    const staged = await readReverieLeads(tmp);
    expect(staged).toHaveLength(1);
    expect(staged[0]!.id).toBe(result.accepted[0]!.id);
    expect(staged[0]!.status).toBe('pending');
    expect(staged[0]!.sourceIds).toEqual([
      'fact:collective:capteur-salon',
      'fact:collective:store-salon',
    ]);

    // Jamais promue automatiquement en mémoire ni en leçon
    expect(manager.listMemories('project')).toHaveLength(0);
    expect(manager.listMemories('user')).toHaveLength(0);
    expect(manager.getContextForPrompt()).toBe('');
  });

  it('respecte les plafonds : aucun appel modèle si maxCostUsd vaut 0, et arrêt dès que le plafond de coût ou de nombre est atteint', async () => {
    const zeroCostProvider: ReverieLlmProvider = vi.fn(async () => ({
      lead: 'ne doit jamais être appelé',
      costUsd: 0.001,
    }));

    const zeroCostResult = await runReveriePass({
      cwd: tmp,
      now: 1700000001000,
      seed: 42,
      sources: FIXTURE_SOURCES,
      maxAssociations: 2,
      maxCostUsd: 0,
      env: { CODEBUDDY_MODEL: 'test-session' },
      llmProvider: zeroCostProvider,
    });

    expect(zeroCostProvider).not.toHaveBeenCalled();
    expect(zeroCostResult.llmCalls).toBe(0);
    expect(zeroCostResult.spentCostUsd).toBe(0);
    // Synthèse déterministe sans modèle produite dans la limite de maxAssociations
    expect(zeroCostResult.accepted.length).toBeLessThanOrEqual(2);
    expect(zeroCostResult.accepted.length).toBeGreaterThan(0);

    // Test du plafond de coût > 0 qui bloque le 2e appel
    const cappedProvider: ReverieLlmProvider = vi.fn(async (req) => ({
      lead: `Piste [${req.sourceA.id}, ${req.sourceB.id}] (${req.sharedConcept}) : rapprocher ${req.sharedConcept} capteur optique et store motorisé batterie radiateur.`,
      costUsd: 0.005,
    }));

    const cappedResult = await runReveriePass({
      cwd: tmp,
      now: 1700000002000,
      seed: 42,
      sources: FIXTURE_SOURCES,
      maxAssociations: 5,
      maxCostUsd: 0.005,
      env: { CODEBUDDY_MODEL: 'test-session' },
      llmProvider: cappedProvider,
    });

    expect(cappedProvider).toHaveBeenCalledTimes(1);
    expect(cappedResult.llmCalls).toBe(1);
    expect(cappedResult.spentCostUsd).toBeCloseTo(0.005, 5);
  });

  it('lit les sources depuis le CKG et la mémoire persistante quand aucune liste de sources n est injectée', async () => {
    const ledgerPath = path.join(tmp, 'ckg-ledger.jsonl');
    const ckg = new CollectiveKnowledgeGraph({
      ledgerPath,
      persistentEmbeddingCache: false,
    });
    ckg.remember({
      type: 'fact',
      name: 'capteur-salon',
      text: 'Le capteur optique du salon sature vers 18h face à la verrière ouest.',
    });

    const manager = getMemoryManager({
      projectMemoryPath: path.join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
      userMemoryPath: path.join(tmp, 'user-memory.md'),
    });
    await manager.initialize();
    await manager.remember(
      'store-salon',
      'Le store motorisé du salon descend automatiquement quand la luminosité dépasse 80 pourcent.',
      { scope: 'project', category: 'context' },
    );

    const result = await runReveriePass({
      cwd: tmp,
      now: 1700000003000,
      seed: 11,
      ckg,
      memoryManager: manager,
      maxCostUsd: 0,
      maxAssociations: 2,
    });

    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]!.sharedConcept).toBe('salon');
    expect(result.accepted[0]!.sourceIds.sort()).toEqual(
      ['fact:collective:capteur-salon', 'memory:project:store-salon'].sort(),
    );
  });

  it('preuve OFF par défaut : quand CODEBUDDY_DREAM_REVERIE est absente, runDreamingPass est identique octet pour octet', async () => {
    const dirDefault = await mkdtemp(path.join(os.tmpdir(), 'dream-off-default-'));
    const dirUnset = await mkdtemp(path.join(os.tmpdir(), 'dream-off-reference-'));

    try {
      delete process.env.CODEBUDDY_DREAM_REVERIE;
      delete process.env.CODEBUDDY_DREAM_ASSOCIATE;
      expect(isReverieEnabled(process.env)).toBe(false);

      const samplePerceptions = [
        {
          modality: 'vital',
          kind: 'heartbeat',
          salience: 5,
          receivedAt: 1000,
          tsMs: 100,
          payload: { load1: 0.25 },
        },
        {
          modality: 'vision',
          kind: 'scene_described',
          salience: 180,
          receivedAt: 1050,
          tsMs: 150,
          payload: { description: 'lampe posée sur le bureau calme' },
        },
      ];

      // Exécution 1 : référence pure sans rêverie
      resetMemoryManagerForTests();
      getMemoryManager({
        projectMemoryPath: path.join(dirUnset, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
        userMemoryPath: path.join(dirUnset, 'user-memory.md'),
      });
      getSensoryMemory().drain();
      for (const p of samplePerceptions) getSensoryMemory().push({ ...p });
      const infoLogs1: string[] = [];
      const spy1 = vi.spyOn(logger, 'info').mockImplementation((msg: string) => {
        infoLogs1.push(msg);
      });
      const summary1 = await runDreamingPass({ cwd: dirUnset, now: 5000, reverieEnabled: false });
      spy1.mockRestore();

      // Exécution 2 : comportement par défaut (CODEBUDDY_DREAM_REVERIE absente)
      resetMemoryManagerForTests();
      getMemoryManager({
        projectMemoryPath: path.join(dirDefault, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
        userMemoryPath: path.join(dirDefault, 'user-memory.md'),
      });
      getSensoryMemory().drain();
      for (const p of samplePerceptions) getSensoryMemory().push({ ...p });
      const infoLogs2: string[] = [];
      const spy2 = vi.spyOn(logger, 'info').mockImplementation((msg: string) => {
        infoLogs2.push(msg);
      });
      const summary2 = await runDreamingPass({ cwd: dirDefault, now: 5000 });
      spy2.mockRestore();

      // Comparaison octet pour octet : résumé retourné, fichiers produits, contenu de dreams.jsonl et logs
      expect(Buffer.from(JSON.stringify(summary2))).toEqual(Buffer.from(JSON.stringify(summary1)));
      const files1 = (await readdir(path.join(dirUnset, '.codebuddy', 'companion'))).sort();
      const files2 = (await readdir(path.join(dirDefault, '.codebuddy', 'companion'))).sort();
      expect(files2).toEqual(files1);
      expect(files2).toEqual(['dreams.jsonl']);

      const dreamsBytes1 = await readFile(path.join(dirUnset, '.codebuddy', 'companion', 'dreams.jsonl'));
      const dreamsBytes2 = await readFile(path.join(dirDefault, '.codebuddy', 'companion', 'dreams.jsonl'));
      expect(dreamsBytes2.equals(dreamsBytes1)).toBe(true);
      expect(infoLogs2).toEqual(infoLogs1);
    } finally {
      await rm(dirDefault, { recursive: true, force: true });
      await rm(dirUnset, { recursive: true, force: true });
    }
  });

  it('déclenche la rêverie depuis runDreamingPass au repos quand CODEBUDDY_DREAM_REVERIE=true, et ne la déclenche pas pendant la parole active', async () => {
    process.env.CODEBUDDY_DREAM_REVERIE = 'true';

    // 1. Pendant une parole active (audio/speech_start), le robot n'est pas au repos -> aucune rêverie
    getSensoryMemory().drain();
    getSensoryMemory().push({
      modality: 'audio',
      kind: 'speech_start',
      salience: 200,
      receivedAt: 2000,
      payload: {},
    });
    await runDreamingPass({
      cwd: tmp,
      now: 2100,
      promote: async () => {},
      reverieOptions: {
        seed: 42,
        sources: FIXTURE_SOURCES,
        maxCostUsd: 0,
      },
    });
    expect(await readReverieLeads(tmp)).toHaveLength(0);

    // 2. Au repos (vital/heartbeat, charge basse), la rêverie s'exécute et remplit le sas
    getSensoryMemory().drain();
    getSensoryMemory().push({
      modality: 'vital',
      kind: 'heartbeat',
      salience: 5,
      receivedAt: 3000,
      payload: { load1: 0.2 },
    });
    await runDreamingPass({
      cwd: tmp,
      now: 3100,
      promote: async () => {},
      reverieOptions: {
        seed: 42,
        sources: FIXTURE_SOURCES,
        maxCostUsd: 0,
        maxAssociations: 2,
      },
    });
    const leads = await readReverieLeads(tmp);
    expect(leads.length).toBeGreaterThan(0);
    expect(leads.length).toBeLessThanOrEqual(2);
    expect(leads[0]!.status).toBe('pending');
  });
});

it('uses the saved local model for fast reverie without a provider variable', async () => {
  const { getSettingsManager } = await import('../../src/utils/settings-manager.js');
  const settings = getSettingsManager();
  const saved = { provider: 'ollama', model: 'local-chat', baseURL: 'http://localhost:11434/v1' };
  const read = vi.spyOn(settings, 'readUserSettingsIfPresent').mockReturnValue(saved);
  const model = vi.spyOn(settings, 'getCurrentModel').mockReturnValue(saved.model);
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'fast-role-'));
  try {
    const llmProvider = vi.fn(async () => null);
    await runReveriePass({ cwd, env: {}, seed: 42, sources: FIXTURE_SOURCES, maxCostUsd: 1, llmProvider });
    expect(llmProvider).toHaveBeenCalledWith(expect.objectContaining({ provider: 'ollama', model: saved.model }));
  } finally {
    read.mockRestore();
    model.mockRestore();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('uses the inexpensive Grok model for budgeted reverie with discovery off', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'fast-grok-'));
  try {
    const llmProvider = vi.fn(async () => null);
    await runReveriePass({ cwd, env: { GROK_API_KEY: 'test', GROK_MODEL: 'grok-4-latest' },
      seed: 42, sources: FIXTURE_SOURCES, maxCostUsd: 1, llmProvider });
    expect(llmProvider).toHaveBeenCalledWith(expect.objectContaining({ provider: 'grok', model: 'grok-code-fast-1' }));
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it.each(['openai', undefined])('follows a live provider switch for fast reverie (route provider %s)', async provider => {
  const { publishSessionLlmRoute, releaseSessionLlmRoute, runInSession } = await import('../../src/providers/session-llm-route.js');
  const owner = {};
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'fast-switch-'));
  publishSessionLlmRoute(owner, () => ({ provider, model: 'expensive', baseURL: 'https://api.openai.com/v1', apiKey: 'test' }));
  try {
    const llmProvider = vi.fn(async () => null);
    await runInSession(owner, () => runReveriePass({ cwd, env: { GROK_API_KEY: 'test' }, seed: 42,
      sources: FIXTURE_SOURCES, maxCostUsd: 1, llmProvider }));
    expect(llmProvider).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openai', model: 'gpt-6-luna' }));
  } finally {
    releaseSessionLlmRoute(owner);
    await rm(cwd, { recursive: true, force: true });
  }
});

it('sends the fast model to its own provider with another local runtime saved', async () => {
  const { CodeBuddyClient } = await import('../../src/codebuddy/client.js');
  const { getSettingsManager } = await import('../../src/utils/settings-manager.js');
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'fast-route-'));
  const saved = { provider: 'ollama', model: 'local-tag', baseURL: 'http://127.0.0.1:11434/v1' };
  vi.spyOn(getSettingsManager(), 'loadUserSettings').mockReturnValue(saved);
  vi.stubEnv('OPENAI_API_KEY', 'test');
  const chat = vi.spyOn(CodeBuddyClient.prototype, 'chat').mockRejectedValue(new Error('test stop'));
  try {
    await runReveriePass({ cwd, seed: 42, sources: FIXTURE_SOURCES, maxCostUsd: 1 });
    const client = chat.mock.contexts[0] as CodeBuddyClient;
    expect(client.getCurrentModel()).toBe('gpt-6-luna');
    expect(client.getBaseURL()).toBe('https://api.openai.com/v1');
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
});

it.each([undefined, 'openai'])('never sends the model of another provider to the session (route provider %s)', async provider => {
  const { CodeBuddyClient } = await import('../../src/codebuddy/client.js');
  const { publishSessionLlmRoute, releaseSessionLlmRoute, runInSession } = await import('../../src/providers/session-llm-route.js');
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'role-route-'));
  const owner = {};
  publishSessionLlmRoute(owner, () => ({ provider, model: 'expensive', baseURL: 'https://api.openai.com/v1', apiKey: 'test' }));
  vi.stubEnv('CODEBUDDY_PROVIDER', 'gemini');
  vi.stubEnv('GEMINI_API_KEY', 'other');
  const chat = vi.spyOn(CodeBuddyClient.prototype, 'chat').mockRejectedValue(new Error('test stop'));
  try {
    await runInSession(owner, () => runReveriePass({ cwd, role: 'video', seed: 42, sources: FIXTURE_SOURCES, maxCostUsd: 1 }));
    const clients = chat.mock.contexts as CodeBuddyClient[];
    expect(clients.length).toBeGreaterThan(0);
    for (const client of clients) {
      expect(client.getCurrentModel()).toBe('gemini-2.5-flash');
      expect(client.getBaseURL()).toContain('generativelanguage.googleapis.com');
    }
  } finally {
    releaseSessionLlmRoute(owner);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
});
