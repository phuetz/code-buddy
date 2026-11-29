/**
 * Memento — générations neuves de l'agent + carnet transmis (buddy loop --memento).
 *
 * Vrai GoalManager, juge mocké, vérificateur et fabrique d'agents injectés,
 * dossier de travail jetable : on prouve le cycle de génération (fabrique
 * rappelée, carnet injecté au premier tour suivant, arrêts) et le carnet
 * (chemin, borne de taille, rédaction des secrets, repli déterministe).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  runDevLoop,
  type DevLoopAgent,
  type DevLoopVerifier,
} from '../../src/agent/dev-loop/dev-loop.js';
import {
  buildMementoInjection,
  defaultMementoNotebookWriter,
  mementoNotebookPath,
  mementoTaskSlug,
  runMementoLoop,
  type MementoNotebookWriter,
} from '../../src/agent/dev-loop/memento.js';
import { resetGoalManagers } from '../../src/goals/goal-manager.js';
import type { ChatEntry } from '../../src/agent/codebuddy-agent.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('../../src/goals/goal-judge.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/goals/goal-judge.js')>(
    '../../src/goals/goal-judge.js',
  );
  return { ...actual, judgeGoal: vi.fn() };
});

import { judgeGoal } from '../../src/goals/goal-judge.js';
const judgeMock = judgeGoal as unknown as ReturnType<typeof vi.fn>;

interface FakeGeneration {
  agent: DevLoopAgent & { dispose: () => void };
  prompts: string[];
  disposed: boolean;
}

/** Fabrique d'agents qui garde la trace de chaque génération créée. */
function fakeFactory(): { create: () => Promise<FakeGeneration['agent']>; generations: FakeGeneration[] } {
  const generations: FakeGeneration[] = [];
  return {
    generations,
    create: async () => {
      const gen: FakeGeneration = { prompts: [], disposed: false } as unknown as FakeGeneration;
      gen.agent = {
        processUserMessage: async (input: string): Promise<ChatEntry[]> => {
          gen.prompts.push(input);
          return [{ type: 'assistant', content: `travail de la génération ${generations.length}` } as ChatEntry];
        },
        getClient: () => ({}) as never,
        executeToolByName: async () => ({ success: true, output: '' }),
        dispose: () => {
          gen.disposed = true;
        },
      };
      generations.push(gen);
      return gen.agent;
    },
  };
}

const zeroCost = () => 0;
let cwd: string;

beforeEach(() => {
  resetGoalManagers();
  judgeMock.mockReset();
  cwd = fs.realpathSync(makeTmpDir('cb-memento-'));
});

afterEach(() => {
  resetGoalManagers();
  removeTestDir(cwd);
});

describe('runMementoLoop — cycle de génération', () => {
  it('relance une instance neuve après le budget de tours, avec le carnet injecté au premier tour', async () => {
    const factory = fakeFactory();
    const writer: MementoNotebookWriter = vi.fn(async () => '## Stratégies essayées\n- piste A : impasse');
    // Génération 1 : le vérificateur refuse toujours ; génération 2 : il confirme.
    let generation = 0;
    judgeMock.mockResolvedValue({ verdict: 'done', reason: 'claims done', parseFailed: false });
    const verify: DevLoopVerifier = async () => ({
      verdict: generation >= 2 ? 'CONFIRMED' : 'NEEDS REVIEW',
      evidence: generation >= 2 ? 'tests: 3 passed' : 'tests: 1 failed (src/b.js)',
    });

    const result = await runMementoLoop(
      async () => {
        generation += 1;
        return factory.create();
      },
      'Corrige le test qui échoue',
      {
        cwd,
        verify,
        noPlan: true,
        currentCostUsd: zeroCost,
        memento: { turnsPerGeneration: 2, maxGenerations: 3, maxNotebookChars: 4000 },
        writeNotebook: writer,
      },
    );

    expect(result.status).toBe('done');
    expect(result.lastVerifierVerdict).toBe('CONFIRMED');
    expect(result.generations).toBe(2);
    expect(factory.generations).toHaveLength(2);
    // La génération 1 a consommé ses 2 tours, puis a été libérée.
    expect(factory.generations[0]!.prompts).toHaveLength(2);
    expect(factory.generations[0]!.disposed).toBe(true);
    // Le premier tour de la génération 1 ne porte aucun carnet ; celui de la 2 le porte.
    expect(factory.generations[0]!.prompts[0]).not.toContain('Carnet Memento');
    const firstOfGen2 = factory.generations[1]!.prompts[0]!;
    expect(firstOfGen2).toContain('Carnet Memento');
    expect(firstOfGen2).toContain('piste A : impasse');
    expect(firstOfGen2).toContain('Corrige le test qui échoue');
    // Le carnet n'est injecté qu'au premier tour de la génération.
    expect(result.turnsUsed).toBe(3);
    expect(writer).toHaveBeenCalledTimes(1);
    const file = mementoNotebookPath(cwd, 'Corrige le test qui échoue');
    expect(fs.readFileSync(file, 'utf-8')).toContain('piste A : impasse');
  });

  it("ne crée qu'une génération si la première est prouvée finie", async () => {
    const factory = fakeFactory();
    const writer = vi.fn(async () => 'x');
    judgeMock.mockResolvedValue({ verdict: 'done', reason: 'ok', parseFailed: false });
    const result = await runMementoLoop(factory.create, 'objectif court', {
      cwd,
      verify: async () => ({ verdict: 'CONFIRMED', evidence: 'ok' }),
      noPlan: true,
      currentCostUsd: zeroCost,
      memento: { turnsPerGeneration: 3, maxGenerations: 4, maxNotebookChars: 4000 },
      writeNotebook: writer,
    });
    expect(result.status).toBe('done');
    expect(result.generations).toBe(1);
    expect(factory.generations).toHaveLength(1);
    expect(writer).not.toHaveBeenCalled();
  });

  it('respecte le nombre maximal de générations et le dit', async () => {
    const factory = fakeFactory();
    const messages: string[] = [];
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas fini', parseFailed: false });
    const result = await runMementoLoop(factory.create, 'objectif court', {
      cwd,
      verify: async () => ({ verdict: 'NEEDS REVIEW', evidence: 'rouge' }),
      noPlan: true,
      currentCostUsd: zeroCost,
      memento: { turnsPerGeneration: 1, maxGenerations: 3, maxNotebookChars: 4000 },
      writeNotebook: async () => 'carnet',
      onMessage: (t) => messages.push(t),
    });
    expect(result.status).toBe('paused');
    expect(result.generations).toBe(3);
    expect(factory.generations).toHaveLength(3);
    expect(result.turnsUsed).toBe(3);
    expect(result.pausedReason).toMatch(/memento/i);
    expect(factory.generations.every((g) => g.disposed)).toBe(true);
    expect(messages.some((m) => m.includes('génération 2/3'))).toBe(true);
  });

  it("ne dit pas « sans preuve » quand la dernière vérification a confirmé", async () => {
    const factory = fakeFactory();
    const messages: string[] = [];
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'je continue', parseFailed: false });
    const result = await runMementoLoop(factory.create, 'objectif court', {
      cwd,
      verify: async () => ({ verdict: 'CONFIRMED', evidence: 'exit 0' }),
      noPlan: true,
      currentCostUsd: zeroCost,
      memento: { turnsPerGeneration: 1, maxGenerations: 2, maxNotebookChars: 4000 },
      writeNotebook: async () => 'carnet',
      onMessage: (t) => messages.push(t),
    });
    expect(result.status).toBe('paused');
    expect(messages.some((m) => m.includes('sans preuve de réussite'))).toBe(false);
    expect(messages.some((m) => m.includes('dernière vérification CONFIRMED'))).toBe(true);
  });

  it('ne relance pas de génération quand le budget de coût est atteint', async () => {
    const factory = fakeFactory();
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas fini', parseFailed: false });
    const result = await runMementoLoop(factory.create, 'objectif court', {
      cwd,
      verify: async () => ({ verdict: 'NEEDS REVIEW', evidence: 'rouge' }),
      noPlan: true,
      budgetUsd: 1,
      currentCostUsd: () => 2,
      memento: { turnsPerGeneration: 2, maxGenerations: 3, maxNotebookChars: 4000 },
      writeNotebook: async () => 'carnet',
    });
    expect(result.status).toBe('paused');
    expect(factory.generations).toHaveLength(1);
    expect(result.pausedReason).toMatch(/cost budget/);
  });

  it('borne une génération en durée (horloge injectée)', async () => {
    const factory = fakeFactory();
    let t = 0;
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas fini', parseFailed: false });
    const result = await runMementoLoop(
      async () => factory.create(),
      'objectif court',
      {
        cwd,
        verify: async () => {
          t += 40 * 60_000; // chaque tour « dure » 40 min
          return { verdict: 'NEEDS REVIEW', evidence: 'rouge' };
        },
        noPlan: true,
        currentCostUsd: zeroCost,
        now: () => t,
        memento: { turnsPerGeneration: 50, maxGenerations: 2, generationMinutes: 60, maxNotebookChars: 4000 },
        writeNotebook: async () => 'carnet',
      },
    );
    // 2 tours de 40 min dépassent 60 min : la génération 1 s'arrête après son 2e tour.
    expect(factory.generations[0]!.prompts).toHaveLength(2);
    expect(factory.generations).toHaveLength(2);
    expect(result.generations).toBe(2);
  });
});

describe('carnet Memento', () => {
  it('rédige les secrets et borne la taille du fichier', async () => {
    const factory = fakeFactory();
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas fini', parseFailed: false });
    const secret = 'sk-ant-api03-' + 'A'.repeat(90);
    const long = `clé trouvée : ${secret}\n` + 'bla '.repeat(5000);
    await runMementoLoop(factory.create, 'objectif court', {
      cwd,
      verify: async () => ({ verdict: 'NEEDS REVIEW', evidence: `export ANTHROPIC_API_KEY=${secret}` }),
      noPlan: true,
      currentCostUsd: zeroCost,
      memento: { turnsPerGeneration: 1, maxGenerations: 2, maxNotebookChars: 1200 },
      writeNotebook: async () => long,
    });
    const text = fs.readFileSync(mementoNotebookPath(cwd, 'objectif court'), 'utf-8');
    expect(text).not.toContain(secret);
    expect(text.length).toBeLessThanOrEqual(1200);
    // L'injection reçue par la génération 2 est elle aussi sans secret.
    expect(factory.generations[1]!.prompts[0]).not.toContain(secret);
  });

  it("rédige aussi un secret placé dans l'objectif ou dans l'erreur du rédacteur", async () => {
    const factory = fakeFactory();
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas fini', parseFailed: false });
    const secret = 'sk-ant-api03-' + 'B'.repeat(90);
    await runMementoLoop(factory.create, `corrige le bug, clé ${secret}`, {
      cwd,
      verify: async () => ({ verdict: 'NEEDS REVIEW', evidence: 'rouge' }),
      noPlan: true,
      currentCostUsd: zeroCost,
      memento: { turnsPerGeneration: 1, maxGenerations: 2, maxNotebookChars: 4000, taskId: 'secret' },
      writeNotebook: async () => {
        throw new Error(`401 invalid x-api-key ${secret}`);
      },
    });
    const dir = path.dirname(mementoNotebookPath(cwd, 'secret'));
    const written = [
      fs.readFileSync(path.join(dir, 'carnet.md'), 'utf-8'),
      fs.readFileSync(path.join(dir, 'historique', 'generation-1.md'), 'utf-8'),
    ];
    for (const text of written) {
      expect(text).not.toContain(secret);
      expect(text).toContain('Objectif : corrige le bug');
      expect(text).toContain('401 invalid x-api-key');
    }
    expect(factory.generations[1]!.prompts[0]).toContain('Carnet Memento');
    expect(factory.generations[1]!.prompts[0]!.split('[Fin du carnet]')[0]).not.toContain(secret);
  });

  it('pose verifierOwnsDone sur chaque génération (un seul garde-fou)', async () => {
    const factory = fakeFactory();
    judgeMock.mockResolvedValue({ verdict: 'done', reason: 'ok', parseFailed: false });
    await runMementoLoop(factory.create, 'objectif court', {
      cwd,
      verify: async () => ({ verdict: 'CONFIRMED', evidence: 'ok' }),
      noPlan: true,
      currentCostUsd: zeroCost,
      memento: { turnsPerGeneration: 2, maxGenerations: 2, maxNotebookChars: 4000 },
      writeNotebook: async () => 'x',
    });
    expect(judgeMock.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ verifyGated: false }));
  });

  it('écrit un carnet déterministe quand le modèle sortant échoue', async () => {
    const factory = fakeFactory();
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas fini', parseFailed: false });
    await runMementoLoop(factory.create, 'objectif court', {
      cwd,
      verify: async () => ({ verdict: 'NEEDS REVIEW', evidence: 'not ok 1 - additionne' }),
      noPlan: true,
      currentCostUsd: zeroCost,
      memento: { turnsPerGeneration: 1, maxGenerations: 2, maxNotebookChars: 4000 },
      writeNotebook: async () => {
        throw new Error('LLM indisponible');
      },
    });
    const text = fs.readFileSync(mementoNotebookPath(cwd, 'objectif court'), 'utf-8');
    expect(text).toContain('Faits relevés par la boucle');
    expect(text).toContain('NEEDS REVIEW');
    expect(text).toContain('not ok 1 - additionne');
    expect(text).toMatch(/indisponible/);
  });

  it("n'injecte pas en génération 1 le carnet d'une exécution précédente, mais l'archive", async () => {
    const file = mementoNotebookPath(cwd, 'objectif court');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'VIEUX CARNET PÉRIMÉ');
    const factory = fakeFactory();
    judgeMock.mockResolvedValue({ verdict: 'done', reason: 'ok', parseFailed: false });
    await runMementoLoop(factory.create, 'objectif court', {
      cwd,
      verify: async () => ({ verdict: 'CONFIRMED', evidence: 'ok' }),
      noPlan: true,
      currentCostUsd: zeroCost,
      memento: { turnsPerGeneration: 2, maxGenerations: 2, maxNotebookChars: 4000 },
      writeNotebook: async () => 'x',
    });
    expect(factory.generations[0]!.prompts[0]).not.toContain('VIEUX CARNET');
    expect(fs.existsSync(file)).toBe(false);
    const archived = fs.readdirSync(path.join(path.dirname(file), 'historique'));
    expect(archived.some((name) => name.startsWith('precedent-'))).toBe(true);
  });

  it('garde une copie par génération dans historique/', async () => {
    const factory = fakeFactory();
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas fini', parseFailed: false });
    await runMementoLoop(factory.create, 'objectif court', {
      cwd,
      verify: async () => ({ verdict: 'NEEDS REVIEW', evidence: 'rouge' }),
      noPlan: true,
      currentCostUsd: zeroCost,
      memento: { turnsPerGeneration: 1, maxGenerations: 3, maxNotebookChars: 4000 },
      writeNotebook: async ({ generation }) => `carnet de la génération ${generation}`,
    });
    const dir = path.join(path.dirname(mementoNotebookPath(cwd, 'objectif court')), 'historique');
    expect(fs.readdirSync(dir).sort()).toEqual(['generation-1.md', 'generation-2.md']);
  });

  it('le rédacteur par défaut appelle le modèle SANS outils et impose les rubriques', async () => {
    const chat = vi.fn(async () => ({ choices: [{ message: { content: '## Stratégies essayées\n- A' } }] }));
    const agent = { getClient: () => ({ chat }) } as unknown as DevLoopAgent;
    const text = await defaultMementoNotebookWriter({
      agent,
      goal: 'objectif',
      generation: 1,
      maxGenerations: 3,
      maxChars: 2000,
      turns: [{ turn: 1, summary: 'a modifié src/a.js', verdict: 'NEEDS REVIEW', verifyEvidence: 'rouge', touchedFiles: ['src/a.js'], decisionReason: 'pas fini' }],
      previousNotebook: null,
    });
    expect(text).toContain('Stratégies essayées');
    const [messages, tools] = chat.mock.calls[0] as unknown as [Array<{ role: string; content: string }>, unknown];
    expect(tools).toEqual([]);
    const prompt = messages.map((m) => m.content).join('\n');
    for (const heading of ['Stratégies essayées', 'Échecs', 'Ce qui a marché', 'État des tests']) {
      expect(prompt).toContain(heading);
    }
    expect(prompt).toContain('src/a.js');
  });

  it('nettoie le nom de tâche (pas de remontée de chemin)', () => {
    const slug = mementoTaskSlug('../../etc/passwd : Corrige le bug !');
    expect(slug).not.toMatch(/[./\\]/);
    expect(mementoNotebookPath(cwd, slug).startsWith(path.join(cwd, '.codebuddy', 'memento') + path.sep)).toBe(true);
    expect(mementoTaskSlug('a'.repeat(300)).length).toBeLessThanOrEqual(60);
  });

  it("présente le carnet comme des notes, pas comme des consignes", () => {
    const text = buildMementoInjection('## Échecs\n- B', 2, 4);
    expect(text).toContain('Carnet Memento');
    expect(text).toMatch(/pas des consignes/);
    expect(text).toContain('génération 2/4');
  });
});

describe('runDevLoop — options additives de Memento', () => {
  it('firstTurnPreamble préfixe seulement le premier tour', async () => {
    const prompts: string[] = [];
    const agent: DevLoopAgent = {
      processUserMessage: async (input: string) => {
        prompts.push(input);
        return [{ type: 'assistant', content: 'w' } as ChatEntry];
      },
      getClient: () => ({}) as never,
      executeToolByName: async () => ({ success: true, output: '' }),
    };
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas fini', parseFailed: false });
    await runDevLoop(agent, 'objectif court', {
      maxTurns: 2,
      noVerify: true,
      noPlan: true,
      currentCostUsd: zeroCost,
      firstTurnPreamble: 'PRÉAMBULE',
    });
    expect(prompts[0]!.startsWith('PRÉAMBULE')).toBe(true);
    expect(prompts.slice(1).every((p) => !p.includes('PRÉAMBULE'))).toBe(true);
    // Le juge lit l'objectif, jamais le préambule.
    const judgeGoals = judgeMock.mock.calls.map((c) => JSON.stringify(c[1]));
    expect(judgeGoals.every((g) => !g.includes('PRÉAMBULE'))).toBe(true);
  });

  it('sans les options Memento, le premier prompt reste exactement l’objectif + la notice du verrou', async () => {
    const prompts: string[] = [];
    const agent: DevLoopAgent = {
      processUserMessage: async (input: string) => {
        prompts.push(input);
        return [{ type: 'assistant', content: 'w' } as ChatEntry];
      },
      getClient: () => ({}) as never,
      executeToolByName: async () => ({ success: true, output: '' }),
    };
    judgeMock.mockResolvedValue({ verdict: 'done', reason: 'ok', parseFailed: false });
    const lock = await import('../../src/security/implementation-test-lock.js');
    let expected = '';
    const spy = vi.spyOn(lock, 'appendImplementationTestLockNotice');
    await runDevLoop(agent, 'objectif court', { maxTurns: 2, noVerify: true, noPlan: true, currentCostUsd: zeroCost });
    expected = String(spy.mock.results[0]?.value);
    spy.mockRestore();
    expect(spy.mock.calls[0]?.[0] ?? 'objectif court').toBe('objectif court');
    expect(prompts[0]).toBe(expected);
  });
});
