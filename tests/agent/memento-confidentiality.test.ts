import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  composeMementoNotebook,
  defaultMementoNotebookWriter,
  mementoNotebookPath,
  renderMementoFacts,
  runMementoLoop,
} from '../../src/agent/dev-loop/memento.js';
import type { DevLoopAgent, DevLoopTurnEvidence } from '../../src/agent/dev-loop/dev-loop.js';
import { advanceGoalMemento, armGoalMemento, resetGoalMementosForTests } from '../../src/goals/goal-memento.js';
import { resetGoalManagers } from '../../src/goals/goal-manager.js';
import { disarmImplementationTestLock } from '../../src/security/implementation-test-lock.js';
import { logger } from '../../src/utils/logger.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('../../src/goals/goal-judge.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/goals/goal-judge.js')>(),
  judgeGoal: vi.fn(async () => ({ verdict: 'continue', reason: 'pas fini', parseFailed: false })),
}));

// Jeton synthétique : le test cherche aussi ses fragments, pas seulement la clé entière.
const secret = 'sk-ant-api03-' + 'E'.repeat(40);
const clean = (text: string) => {
  expect(text).not.toContain('sk-ant-');
  expect(text.toLowerCase()).not.toContain('e'.repeat(8));
};
const turn = (overrides: Partial<DevLoopTurnEvidence> = {}): DevLoopTurnEvidence => ({
  turn: 1, summary: 'travail', verdict: 'NEEDS REVIEW', verifyEvidence: 'not ok 1',
  touchedFiles: ['src/calcul.js'], decisionReason: 'pas fini', ...overrides,
});
let cwd: string;
beforeEach(() => {
  resetGoalManagers();
  resetGoalMementosForTests();
  cwd = makeTmpDir('memento-confidentialite-');
});
afterEach(() => {
  vi.restoreAllMocks();
  resetGoalManagers();
  resetGoalMementosForTests();
  disarmImplementationTestLock();
  removeTestDir(cwd);
});

describe('Memento : masquer avant toute transformation', () => {
  it.each([250, 260, 270])('masque l’objectif avant la coupe de 300 caractères (position %i)', (offset) => {
    const text = composeMementoNotebook({
      goal: 'x'.repeat(offset) + secret, generation: 1, modelText: 'notes', facts: 'faits', maxChars: 4000,
    });
    clean(text);
    expect(text).toContain('Objectif :');
    expect(text.length).toBeLessThanOrEqual(4000);
  });

  it('masque l’erreur du rédacteur avant la coupe de 200 caractères', () => {
    clean(composeMementoNotebook({
      goal: 'corriger', generation: 1, modelText: '', modelError: 'x'.repeat(170) + secret,
      facts: 'faits', maxChars: 4000,
    }));
  });

  it('masque les preuves avant leur coupe de 700 caractères', () => {
    const facts = renderMementoFacts('en cours', [turn({ verifyEvidence: 'x'.repeat(670) + secret })]);
    const text = composeMementoNotebook({ goal: 'corriger', generation: 1, modelText: 'notes', facts, maxChars: 4000 });
    clean(text);
    expect(text).toContain('NEEDS REVIEW');
    expect(text).toContain('src/calcul.js');
  });

  it.each(['summary', 'verifyEvidence', 'tail', 'goal', 'previousNotebook'] as const)(
    'le rédacteur ne reçoit pas de fragment de secret (%s)', async (field) => {
      const chat = vi.fn(async () => ({ choices: [{ message: { content: 'notes' } }] }));
      await defaultMementoNotebookWriter({
        agent: { getClient: () => ({ chat }) } as unknown as DevLoopAgent,
        goal: field === 'goal' ? secret : 'corriger', generation: 1, maxGenerations: 2, maxChars: 4000,
        previousNotebook: field === 'previousNotebook' ? 'x'.repeat(2470) + secret : null,
        turns: [turn({
          summary: field === 'summary' ? 'x'.repeat(1170) + secret : 'travail',
          verifyEvidence: field === 'verifyEvidence' ? 'x'.repeat(770) + secret : 'not ok 1',
          decisionReason: field === 'tail' ? secret + 'x'.repeat(8980) : 'pas fini',
        })],
      });
      const [messages] = chat.mock.calls[0] as unknown as [Array<{ content: string }>];
      clean(messages.map(m => m.content).join('\n'));
    },
  );

  it('ne reprend aucun texte dans les chemins, même pour un secret inconnu du filtre', () => {
    const input = 'mot-de-passe-hors-catalogue';
    const file = mementoNotebookPath(cwd, input);
    expect(file).not.toContain(input);
    expect(path.basename(path.dirname(file))).toMatch(/^tache-[a-f0-9]{32}$/);
    expect(mementoNotebookPath(cwd, input)).toBe(file);
    expect(mementoNotebookPath(cwd, input + '2')).not.toBe(file);
    expect(mementoNotebookPath(cwd, '../../' + secret)).toMatch(/[\\/]memento[\\/]tache-[a-f0-9]{32}[\\/]carnet\.md$/);
  });

  it.each([false, true])('CLI : chemins, carnet, archive et injection sûrs (nom explicite : %s)', async explicit => {
    const debug = vi.spyOn(logger, 'debug');
    const prompts: string[] = [];
    const messages: string[] = [];
    const agent: DevLoopAgent = {
      processUserMessage: async prompt => { prompts.push(prompt); return [{ type: 'assistant', content: 'travail' }]; },
      getClient: () => ({}) as never,
      executeToolByName: async () => ({ success: true, output: '' }),
    };
    const goal = explicit ? 'corriger' : secret + ' corriger';
    const result = await runMementoLoop(async () => agent, goal, {
      cwd, noPlan: true, currentCostUsd: () => 0,
      verify: async () => ({ verdict: 'NEEDS REVIEW', evidence: 'x'.repeat(670) + secret }),
      writeNotebook: async () => { throw new Error('x'.repeat(170) + secret); },
      memento: { turnsPerGeneration: 1, maxGenerations: 2, maxNotebookChars: 4000, ...(explicit ? { taskId: secret } : {}) },
      onMessage: text => messages.push(text),
    });
    const root = path.join(cwd, '.codebuddy', 'memento');
    clean(fs.readdirSync(root, { recursive: true }).join('\n'));
    clean(fs.readFileSync(result.notebookPath, 'utf8'));
    clean(fs.readFileSync(path.join(path.dirname(result.notebookPath), 'historique/generation-1.md'), 'utf8'));
    clean(prompts[1]!.split('[Fin du carnet]')[0]!);
    clean(messages.filter(m => m.startsWith('✎')).join('\n'));
    const diagnostic = debug.mock.calls.find(call => call[0] === 'memento: notebook writer failed (fallback)');
    expect(diagnostic).toBeDefined();
    clean(JSON.stringify(diagnostic));
    expect(result.generations).toBe(2);
  });

  it('/loop : protège aussi le dossier par défaut, le carnet et la relance', async () => {
    const debug = vi.spyOn(logger, 'debug');
    const goal = secret + ' corriger';
    await armGoalMemento({ goalId: 'g', goal, cwd, settings: { turnsPerGeneration: 1, maxGenerations: 2, maxNotebookChars: 4000 } });
    const next = await advanceGoalMemento({
      goalId: 'g', turn: 1, client: {} as never, lastResponse: 'travail', verdict: 'NEEDS REVIEW',
      verifyEvidence: 'x'.repeat(670) + secret, decisionReason: 'pas fini',
      writeNotebook: async () => { throw new Error('x'.repeat(170) + secret); },
    });
    expect(next.reset).toBe(true);
    clean(next.preamble!);
    clean(fs.readdirSync(path.join(cwd, '.codebuddy/memento'), { recursive: true }).join('\n'));
    clean(fs.readFileSync(mementoNotebookPath(cwd, goal), 'utf8'));
    const diagnostic = debug.mock.calls.find(call => call[0] === 'goal memento: notebook writer failed (fallback)');
    expect(diagnostic).toBeDefined();
    clean(JSON.stringify(diagnostic));
  });
});
