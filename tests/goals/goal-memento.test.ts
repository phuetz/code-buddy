/**
 * /loop --memento en session : options, frontières de génération, et chemin
 * réel handleLoop → maybeContinueGoalAfterTurn (juge mocké, client factice).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  advanceGoalMemento,
  armGoalMemento,
  getGoalMemento,
  parseLoopMementoArgs,
  resetGoalMementosForTests,
} from '../../src/goals/goal-memento.js';
import { mementoNotebookPath } from '../../src/agent/dev-loop/memento.js';
import { handleLoop } from '../../src/commands/handlers/goal-handler.js';
import { maybeContinueGoalAfterTurn } from '../../src/goals/goal-loop.js';
import { getGoalManager, resetGoalManagers } from '../../src/goals/goal-manager.js';
import { disarmImplementationTestLock } from '../../src/security/implementation-test-lock.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('../../src/goals/goal-judge.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/goals/goal-judge.js')>(
    '../../src/goals/goal-judge.js',
  );
  return { ...actual, judgeGoal: vi.fn() };
});
import { judgeGoal } from '../../src/goals/goal-judge.js';
const judgeMock = judgeGoal as unknown as ReturnType<typeof vi.fn>;

const settings = { turnsPerGeneration: 2, maxGenerations: 2, maxNotebookChars: 2000 };
const fakeClient = () =>
  ({ chat: vi.fn(async () => ({ choices: [{ message: { content: '## Stratégies essayées\n- piste format.js : impasse' } }] })) }) as never;

let dir: string;
beforeEach(() => {
  resetGoalManagers();
  resetGoalMementosForTests();
  judgeMock.mockReset();
  dir = fs.realpathSync(makeTmpDir('cb-goal-memento-'));
});
afterEach(() => {
  resetGoalManagers();
  resetGoalMementosForTests();
  disarmImplementationTestLock();
  removeTestDir(dir);
});

describe('parseLoopMementoArgs', () => {
  it('laisse les arguments intacts sans --memento', () => {
    expect(parseLoopMementoArgs(['corrige', 'le', 'bug'])).toEqual({ args: ['corrige', 'le', 'bug'], settings: null });
  });

  it('lit les réglages et les retire de l’objectif', () => {
    expect(parseLoopMementoArgs(['--memento', '--memento-turns', '2', '--memento-generations=5', 'corrige'])).toEqual({
      args: ['corrige'],
      settings: { turnsPerGeneration: 2, maxGenerations: 5, maxNotebookChars: 4000 },
    });
  });

  it('exige --memento pour activer (un réglage seul ne suffit pas)', () => {
    expect(parseLoopMementoArgs(['--memento-turns', '2', 'corrige']).settings).toBeNull();
  });

  it('refuse un nombre invalide et un carnet sous 500 caractères', () => {
    expect(parseLoopMementoArgs(['--memento', '--memento-turns', 'abc', 'x']).error).toMatch(/entier positif/);
    expect(parseLoopMementoArgs(['--memento', '--memento-notebook-max', '499', 'x']).error).toMatch(/500/);
    expect(parseLoopMementoArgs(['--memento', '--memento-notebook-max', '500', 'x']).settings?.maxNotebookChars).toBe(500);
  });
});

describe('advanceGoalMemento', () => {
  const base = { goalId: 'g1', client: fakeClient(), verdict: 'unverified' as const, decisionReason: 'pas fini' };

  it('demande un contexte neuf à la frontière de tours, avec le carnet', async () => {
    await armGoalMemento({ goalId: 'g1', goal: 'corrige', cwd: dir, settings });
    expect((await advanceGoalMemento({ ...base, turn: 1, lastResponse: 'a' })).reset).toBe(false);
    const step = await advanceGoalMemento({ ...base, turn: 2, lastResponse: 'b' });
    expect(step.reset).toBe(true);
    expect(step.preamble).toContain('piste format.js : impasse');
    expect(step.preamble).toContain('génération 2/2');
    expect(fs.existsSync(mementoNotebookPath(dir, 'corrige'))).toBe(true);
  });

  it('borne aussi en minutes (horloge injectée)', async () => {
    await armGoalMemento({ goalId: 'g1', goal: 'corrige', cwd: dir, settings: { ...settings, turnsPerGeneration: 50, generationMinutes: 10 }, now: 0 });
    expect((await advanceGoalMemento({ ...base, turn: 1, lastResponse: 'a', now: 5 * 60_000 })).reset).toBe(false);
    expect((await advanceGoalMemento({ ...base, turn: 2, lastResponse: 'b', now: 11 * 60_000 })).reset).toBe(true);
  });

  it('se désarme si l’objectif a changé', async () => {
    await armGoalMemento({ goalId: 'g1', goal: 'corrige', cwd: dir, settings });
    expect((await advanceGoalMemento({ ...base, goalId: 'autre', turn: 1, lastResponse: 'a' })).reset).toBe(false);
    expect(getGoalMemento()).toBeUndefined();
  });

  it('signale les générations épuisées', async () => {
    await armGoalMemento({ goalId: 'g1', goal: 'corrige', cwd: dir, settings });
    for (const turn of [1, 2, 3]) await advanceGoalMemento({ ...base, turn, lastResponse: 'x' });
    const step = await advanceGoalMemento({ ...base, turn: 4, lastResponse: 'x' });
    expect(step.exhausted).toBe(true);
    expect(getGoalMemento()).toBeUndefined();
  });
});

describe('carnet de /loop : mêmes faits et mêmes règles que le CLI', () => {
  const base = { goalId: 'g1', verdict: 'NEEDS REVIEW' as const, decisionReason: 'pas fini' };

  it('archive le carnet d’une exécution précédente au lieu de l’écraser', async () => {
    const file = mementoNotebookPath(dir, 'corrige');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'VIEUX CARNET');
    await armGoalMemento({ goalId: 'g1', goal: 'corrige', cwd: dir, settings });
    expect(fs.existsSync(file)).toBe(false);
    const archived = fs.readdirSync(path.join(path.dirname(file), 'historique'));
    expect(archived.some((name) => name.startsWith('precedent-'))).toBe(true);
    const step = await advanceGoalMemento({ ...base, client: fakeClient(), turn: 1, lastResponse: 'a' });
    expect(step.reset).toBe(false);
    const step2 = await advanceGoalMemento({ ...base, client: fakeClient(), turn: 2, lastResponse: 'b' });
    expect(step2.preamble).not.toContain('VIEUX CARNET');
  });

  it('inscrit les fichiers touchés (git status) et la dernière sortie du vérificateur', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    fs.writeFileSync(path.join(dir, 'a.js'), 'x');
    git('add', 'a.js');
    git('-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-qm', 'base');
    await armGoalMemento({ goalId: 'g1', goal: 'corrige', cwd: dir, settings });
    fs.writeFileSync(path.join(dir, 'a.js'), 'y');
    await advanceGoalMemento({ ...base, client: fakeClient(), turn: 1, lastResponse: 'a', verifyEvidence: '$ node --test\n(exit 1)\nnot ok 1 - total' });
    const step = await advanceGoalMemento({ ...base, client: fakeClient(), turn: 2, lastResponse: 'b' });
    expect(step.preamble).toContain('Tour 1 : vérification NEEDS REVIEW ; fichiers : a.js');
    expect(step.preamble).toContain('not ok 1 - total');
  });

  it('rédige un secret placé dans l’objectif', async () => {
    const secret = 'sk-ant-api03-' + 'C'.repeat(90);
    await armGoalMemento({ goalId: 'g1', goal: `corrige ${secret}`, cwd: dir, settings: { ...settings, taskId: 'secret' } });
    await advanceGoalMemento({ ...base, client: fakeClient(), turn: 1, lastResponse: 'a' });
    const step = await advanceGoalMemento({ ...base, client: fakeClient(), turn: 2, lastResponse: 'b' });
    expect(step.preamble).not.toContain(secret);
    expect(fs.readFileSync(mementoNotebookPath(dir, 'secret'), 'utf-8')).not.toContain(secret);
  });
});

describe('/loop --memento de bout en bout (handleLoop → maybeContinueGoalAfterTurn)', () => {
  it('pose mementoReset et injecte le carnet à la fin de la génération', async () => {
    const started = await handleLoop(['--memento', '--memento-turns', '1', '--memento-generations', '2', 'corrige'], { testLockRoot: dir });
    expect(started.passToAI).toBe(true);
    expect(started.entry?.content).toContain('Memento');
    expect(started.prompt).not.toContain('--memento');
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas fini', parseFailed: false });
    const outcome = await maybeContinueGoalAfterTurn({ client: fakeClient(), lastResponse: 'essai 1', interrupted: false });
    expect(outcome?.mementoReset).toBe(true);
    expect(outcome?.continuationPrompt).toContain('Carnet Memento');
    expect(outcome?.continuationPrompt).toContain('piste format.js : impasse');
    expect(fs.readFileSync(mementoNotebookPath(dir, 'corrige'), 'utf-8')).toContain('impasse');
    // Génération 2/2 terminée : plus de génération, l'objectif passe en pause.
    const last = await maybeContinueGoalAfterTurn({ client: fakeClient(), lastResponse: 'essai 2', interrupted: false });
    expect(last?.continuationPrompt).toBeUndefined();
    expect(last?.status).toBe('paused');
    expect(last?.message).toMatch(/Memento : 2 génération/);
  });

  it('le budget de l’objectif suit les générations (le plafond de 20 ne coupe pas Memento)', async () => {
    await handleLoop(['--memento', '--memento-turns', '3', '--memento-generations', '7', 'corrige'], { testLockRoot: dir });
    expect(getGoalManager().state?.maxTurns).toBe(22);
    await handleLoop(['corrige', 'sans', 'memento'], { testLockRoot: dir });
    expect(getGoalManager().state?.maxTurns).toBe(20);
  });

  it('sans --memento, aucune remise à zéro ni carnet', async () => {
    await handleLoop(['corrige'], { testLockRoot: dir });
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas fini', parseFailed: false });
    const outcome = await maybeContinueGoalAfterTurn({ client: fakeClient(), lastResponse: 'essai 1', interrupted: false });
    expect(outcome?.mementoReset).toBeUndefined();
    expect(outcome?.continuationPrompt).not.toContain('Carnet Memento');
    expect(fs.existsSync(path.join(dir, '.codebuddy', 'memento'))).toBe(false);
  });

  it('un nouvel objectif /loop sans --memento désarme le précédent', async () => {
    await handleLoop(['--memento', 'corrige'], { testLockRoot: dir });
    expect(getGoalMemento()).toBeDefined();
    await handleLoop(['autre', 'chose'], { testLockRoot: dir });
    expect(getGoalMemento()).toBeUndefined();
  });
});
