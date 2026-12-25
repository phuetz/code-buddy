/**
 * Chasse aux bogues du 2026-11-09 — zone agent-racine.
 *
 * Défaut affirmé : `CodeBuddyAgent.dispose()` lance le flush de fin de session
 * (HANDOFF.md + leçons proposées), l'inférence dialectique et le hook SessionEnd
 * dans `process.cwd()` au lieu du projet de la session (`workingDirectory`), alors
 * que le tour suivant relit `.codebuddy/HANDOFF.md` dans le dossier de l'outil
 * (`context-pipeline.ts`, `deps.cwd = toolHandler.getWorkingDirectory()`).
 *
 * Ce test affirme le comportement CORRECT : tout doit aller dans le projet B.
 * Le vrai module `session-end-flush` tourne ; seuls les appels LLM et les hooks
 * utilisateur sont remplacés par des espions qui notent le dossier reçu.
 * `process.cwd()` est déplacé dans un dossier jetable A : rien n'est écrit dans
 * le dépôt.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';

const { proposeLessonsMock, proposeMemoriesMock, dialecticMock, isFeatureEnabledMock, hookEvents } = vi.hoisted(() => ({
  proposeLessonsMock: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  proposeMemoriesMock: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  dialecticMock: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  isFeatureEnabledMock: vi.fn((_flag: string) => true),
  hookEvents: [] as Array<{ event: string; cwd: string }>,
}));

vi.mock('../../src/agent/lesson-auto-proposer.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  proposeLessonsFromSession: proposeLessonsMock,
}));

vi.mock('../../src/memory/memory-auto-proposer.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  proposeMemoryCandidatesFromSession: proposeMemoriesMock,
}));

vi.mock('../../src/memory/user-model.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runUserDialecticInference: dialecticMock,
}));

vi.mock('../../src/config/feature-flags.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isFeatureEnabled: isFeatureEnabledMock,
}));

vi.mock('../../src/hooks/user-hooks.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getUserHooksManager: (cwd: string = process.cwd()) => ({
    executeHooks: async (event: string) => {
      hookEvents.push({ event, cwd });
      return [];
    },
  }),
}));

import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import type { ChatEntry } from '../../src/agent/types.js';
import { createIsolatedHome } from '../helpers/isolated-home.js';
import { removeTestDir } from '../helpers/tmp.js';

const isolatedHome = createIsolatedHome('chasse-dispose-flush-home-');
beforeAll(async () => {
  isolatedHome.enter();
  const { getPersonaManager } = await import('../../src/personas/persona-manager.js');
  await getPersonaManager().ready();
});
afterAll(async () => {
  const { getMemoryManager, resetMemoryManagerForTests } = await import('../../src/memory/persistent-memory.js');
  const { getPersonaManager, resetPersonaManager } = await import('../../src/personas/persona-manager.js');
  try {
    await getMemoryManager().initialize().catch(() => undefined);
    await getPersonaManager().ready();
  } finally {
    resetMemoryManagerForTests();
    resetPersonaManager();
    isolatedHome.leave();
  }
});

function sessionWithOpenRisk(): ChatEntry[] {
  const now = new Date();
  const call = { id: 'call-1', type: 'function' as const, function: { name: 'bash', arguments: '{"command":"npm test"}' } };
  return [
    { type: 'user', content: 'Corrige le test rouge du projet B', timestamp: now },
    { type: 'assistant', content: 'Je lance les tests.', timestamp: now, toolCalls: [call] },
    {
      type: 'tool_result',
      content: 'Error: 1 test failed in tests/b.test.ts',
      timestamp: now,
      toolCall: call,
      toolResult: { success: false, error: 'Error: 1 test failed' },
    },
    { type: 'assistant', content: 'Le test échoue encore, il reste à corriger b.ts.', timestamp: now },
  ] as ChatEntry[];
}

describe('dispose() rattache la fin de session au projet de la session', () => {
  const originalCwd = process.cwd();
  const previousHeadless = process.env.CODEBUDDY_HEADLESS;
  const dirs: string[] = [];

  afterEach(() => {
    process.chdir(originalCwd);
    if (previousHeadless === undefined) delete process.env.CODEBUDDY_HEADLESS;
    else process.env.CODEBUDDY_HEADLESS = previousHeadless;
    for (const dir of dirs.splice(0)) removeTestDir(dir);
  });

  it('écrit HANDOFF.md et propose les leçons dans le projet B, pas dans process.cwd() (A)', async () => {
    delete process.env.CODEBUDDY_HEADLESS;
    const processDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chasse-flush-A-')));
    const projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chasse-flush-B-')));
    dirs.push(processDir, projectDir);
    process.chdir(processDir);

    const agent = new CodeBuddyAgent(
      'test-api-key', undefined, undefined, undefined, true, undefined, projectDir,
    );
    // Le tour suivant relirait le relais ici (context-pipeline.ts : deps.cwd).
    expect(fs.realpathSync(agent['toolHandler'].getWorkingDirectory())).toBe(projectDir);

    agent.historyManager.setChatHistory(sessionWithOpenRisk());
    agent.dispose();

    // Le relais est écrit de façon synchrone avant la proposition de leçons,
    // puis viennent les mémoires : attendre ce dernier appel, sans délai fixe.
    await vi.waitFor(() => expect(proposeMemoriesMock).toHaveBeenCalled(), { timeout: 10_000 });
    await vi.waitFor(() => expect(dialecticMock).toHaveBeenCalled(), { timeout: 10_000 });

    const handoffInProject = path.join(projectDir, '.codebuddy', 'HANDOFF.md');
    const handoffInProcessDir = path.join(processDir, '.codebuddy', 'HANDOFF.md');
    const sessionEnd = hookEvents.filter((h) => h.event === 'SessionEnd').map((h) => h.cwd);

    expect.soft({
      handoffInProject: fs.existsSync(handoffInProject),
      handoffInProcessDir: fs.existsSync(handoffInProcessDir),
    }, 'emplacement de .codebuddy/HANDOFF.md').toEqual({ handoffInProject: true, handoffInProcessDir: false });
    expect.soft(proposeLessonsMock.mock.calls[0]?.[1], 'workDir des leçons proposées').toBe(projectDir);
    expect.soft(proposeMemoriesMock.mock.calls[0]?.[1], 'workDir des mémoires proposées').toBe(projectDir);
    expect.soft(dialecticMock.mock.calls[0]?.[1], 'dossier de l\'inférence dialectique').toBe(projectDir);
    expect.soft(sessionEnd, 'dossier du hook SessionEnd').toEqual([projectDir]);
  });
});
