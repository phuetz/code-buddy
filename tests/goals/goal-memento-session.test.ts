import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleLoop } from '../../src/commands/handlers/goal-handler.js';
import { maybeContinueGoalAfterTurn } from '../../src/goals/goal-loop.js';
import { getGoalManager, resetGoalManagers } from '../../src/goals/goal-manager.js';
import { resetGoalMementosForTests } from '../../src/goals/goal-memento.js';
import { GoalStore } from '../../src/goals/goal-store.js';
import { disarmImplementationTestLock } from '../../src/security/implementation-test-lock.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const session = vi.hoisted(() => ({ id: null as string | null, ephemeral: false, create: vi.fn() }));
vi.mock('../../src/persistence/session-store.js', () => ({
  getSessionStore: () => ({
    getCurrentSessionId: () => session.id,
    isEphemeral: () => session.ephemeral,
    createSession: session.create,
  }),
}));
vi.mock('../../src/goals/goal-judge.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/goals/goal-judge.js')>(),
  judgeGoal: vi.fn(async () => ({ verdict: 'continue', reason: 'pas fini', parseFailed: false })),
}));
const args = ['--memento', '--memento-turns', '1', '--memento-generations', '2', 'corrige'];
const client = { chat: vi.fn(async () => ({ choices: [{ message: { content: 'Carnet témoin' } }] })) } as never;
let dir: string;
beforeEach(() => {
  dir = makeTmpDir('memento-session-');
  session.id = null;
  session.ephemeral = false;
  session.create.mockReset().mockImplementation(async () => { session.id = 'session-tui'; });
  resetGoalManagers(new GoalStore({ storeDir: dir }));
  resetGoalMementosForTests();
});
afterEach(() => {
  resetGoalManagers();
  resetGoalMementosForTests();
  disarmImplementationTestLock();
  removeTestDir(dir);
});

it('garde le même objectif après la première sauvegarde TUI, puis accepte pause et reprise', async () => {
  const start = await handleLoop(args, { testLockRoot: dir });
  expect(start.passToAI).toBe(true);
  const goalId = getGoalManager().state?.goalId;
  // Comme persistInteractiveSession après le premier tour : création si absente.
  if (!session.id) await session.create();
  const next = await maybeContinueGoalAfterTurn({ client, lastResponse: 'travail', interrupted: false });
  expect(next?.mementoReset).toBe(true);
  expect(next?.continuationPrompt).toContain('Carnet témoin');
  expect(getGoalManager().state?.goalId).toBe(goalId);
  expect(getGoalManager().state?.turnsUsed).toBe(1);
  await handleLoop(['pause']);
  expect(getGoalManager().state?.status).toBe('paused');
  await handleLoop(['resume']);
  expect(getGoalManager().state?.goalId).toBe(goalId);
  expect(getGoalManager().isActive()).toBe(true);
});

it('ne crée pas de session sans Memento', async () => {
  await handleLoop(['corrige'], { testLockRoot: dir });
  expect(session.create).not.toHaveBeenCalled();
});

it.each(['existante', 'éphémère', 'explicite'] as const)('préserve une session %s', async kind => {
  if (kind === 'existante') session.id = 'session-tui';
  if (kind === 'éphémère') session.ephemeral = true;
  await handleLoop(args, { testLockRoot: dir, ...(kind === 'explicite' ? { sessionKey: 'autre' } : {}) });
  expect(session.create).not.toHaveBeenCalled();
  const next = await maybeContinueGoalAfterTurn({ client, lastResponse: 'travail', interrupted: false,
    ...(kind === 'explicite' ? { sessionKey: 'autre' } : {}) });
  expect(next?.mementoReset).toBe(true);
});

it('refuse le démarrage si la session ne peut pas être initialisée', async () => {
  session.create.mockRejectedValue(new Error('disque indisponible'));
  const result = await handleLoop(args, { testLockRoot: dir });
  expect(result.passToAI).toBeFalsy();
  expect(result.entry?.content).toBe(`❌ Impossible d'initialiser la session Memento ; aucun objectif démarré.`);
  expect(result.failed).toBe(true);
  expect(getGoalManager().hasGoal()).toBe(false);
});
