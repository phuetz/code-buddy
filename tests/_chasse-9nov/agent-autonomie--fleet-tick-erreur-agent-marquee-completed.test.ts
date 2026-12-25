/**
 * Chasse aux bogues du 2026-11-09 — reproduction.
 *
 * Défaut affirmé : dans `runFleetTick`, le catch autour de l'appel agent
 * (src/agent/autonomous/fleet-tick-handler.ts:670-675) avale toute
 * exception autre que FLEET_TICK_TIMEOUT. Le tick continue vers l'étape 9
 * et marque la tâche « completed », commit `complete: …` puis envoi.
 *
 * Ce test affirme le comportement CORRECT : un agent qui lève une erreur
 * donne `{ kind: 'blocked', reason: 'agent_error' }`, tâche `blocked`,
 * erreur dans `issues`, aucun commit `complete:`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { runFleetTick } from '../../src/agent/autonomous/fleet-tick-handler.js';
import type {
  FleetTask,
  FleetTasksFile,
  WorklogFile,
} from '../../src/agent/autonomous/fleet-task-types.js';

// La remontée de leçons de saga ne doit jamais toucher la mémoire réelle.
vi.mock('../../src/fleet/saga-store.js', () => ({
  loadRelevantSagaLessons: async () => [],
}));

function makeTask(overrides: Partial<FleetTask> = {}): FleetTask {
  return {
    id: 'T1',
    title: 'Tâche de test',
    description: 'Faire la chose',
    status: 'open',
    priority: 'high',
    claimedBy: null,
    claimedAt: null,
    filesToModify: ['journal/test.md'],
    acceptanceCriteria: ['fait'],
    createdBy: 'test',
    createdAt: '2026-11-09T00:00:00Z',
    ...overrides,
  };
}

describe('runFleetTick — un agent qui lève une erreur ne clôt pas la tâche', () => {
  let repoPath: string;
  let gitCalls: string[];

  const gitRun = async (args: string[]) => {
    gitCalls.push(args.join(' '));
    return { stdout: '', stderr: '', code: 0 };
  };

  function seed(task: FleetTask): void {
    const dir = path.join(repoPath, '.codebuddy');
    fs.mkdirSync(dir, { recursive: true });
    const tasks: FleetTasksFile = { version: '0.1', tasks: [task] } as FleetTasksFile;
    const worklog: WorklogFile = { version: '0.1', entries: [] } as WorklogFile;
    fs.writeFileSync(path.join(dir, 'colab-tasks.json'), JSON.stringify(tasks));
    fs.writeFileSync(path.join(dir, 'colab-worklog.json'), JSON.stringify(worklog));
  }

  function readTasks(): FleetTasksFile {
    return JSON.parse(
      fs.readFileSync(path.join(repoPath, '.codebuddy', 'colab-tasks.json'), 'utf8'),
    ) as FleetTasksFile;
  }

  function readWorklog(): WorklogFile {
    return JSON.parse(
      fs.readFileSync(path.join(repoPath, '.codebuddy', 'colab-worklog.json'), 'utf8'),
    ) as WorklogFile;
  }

  beforeEach(() => {
    repoPath = makeTmpDir('chasse-fleet-tick-');
    gitCalls = [];
  });

  afterEach(() => {
    removeTestDir(repoPath);
  });

  it('agent simple : erreur 401 → blocked/agent_error, pas de commit « complete: »', async () => {
    seed(makeTask());

    const outcome = await runFleetTick({
      repoPath,
      host: 'h',
      gitRun,
      agentRun: async () => {
        throw new Error('401 Unauthorized');
      },
    });

    expect.soft(outcome).toMatchObject({ kind: 'blocked', taskId: 'T1', reason: 'agent_error' });
    expect.soft(readTasks().tasks[0]?.status).toBe('blocked');
    const last = readWorklog().entries.at(-1);
    expect.soft(JSON.stringify(last?.issues ?? [])).toContain('401 Unauthorized');
    expect.soft(gitCalls).not.toContain('commit -m complete: T1 by h');
  });

  it('chaîne Hermes : erreur au 1er étage → blocked/agent_error, pas de commit « complete: »', async () => {
    seed(makeTask({ chainRoles: ['research', 'review'] }));

    const outcome = await runFleetTick({
      repoPath,
      host: 'h',
      gitRun,
      agentRun: async () => {
        throw new Error('401 Unauthorized');
      },
    });

    expect.soft(outcome).toMatchObject({ kind: 'blocked', taskId: 'T1', reason: 'agent_error' });
    expect.soft(readTasks().tasks[0]?.status).toBe('blocked');
    expect.soft(gitCalls).not.toContain('commit -m complete: T1 by h');
  });
});
