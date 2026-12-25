/**
 * Verrou des tests pendant buddy loop, et remontée de flag_inconsistent_test.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  makeShellVerifier,
  runDevLoop,
  defaultDevLoopVerifier,
  type DevLoopAgent,
} from '../../src/agent/dev-loop/dev-loop.js';
import type { ChatEntry } from '../../src/agent/codebuddy-agent.js';
import { resetGoalManagers } from '../../src/goals/goal-manager.js';
import { maybeContinueGoalAfterTurn } from '../../src/goals/goal-loop.js';
import { handleGoal, handleLoop } from '../../src/commands/handlers/goal-handler.js';
import {
  disarmImplementationTestLock,
  getImplementationTestLock,
} from '../../src/security/implementation-test-lock.js';
import {
  inconsistentTestJournalPath,
  resetInconsistentTestFlags,
  snapshotInconsistentTestFlags,
} from '../../src/agent/dev-loop/inconsistent-tests.js';
import { FlagInconsistentTestTool } from '../../src/tools/registry/flag-inconsistent-test-tool.js';
import { WorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

const capturedInstructions: string[] = [];

vi.mock('../../src/goals/goal-judge.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/goals/goal-judge.js')>(
    '../../src/goals/goal-judge.js',
  );
  return {
    ...actual,
    judgeGoal: vi.fn(),
  };
});

vi.mock('../../src/agent/specialized/agent-registry.js', () => ({
  getAgentRegistry: () => ({
    getAll: () => [{ name: 'verifier' }],
    executeOn: vi.fn(async (_name: string, request: { params?: { instruction?: string } }) => {
      capturedInstructions.push(request.params?.instruction ?? '');
      return { success: true, output: 'CONFIRMED', metadata: { verdict: 'CONFIRMED' } };
    }),
  }),
  initializeAgentRegistry: vi.fn(async () => undefined),
}));

import { judgeGoal } from '../../src/goals/goal-judge.js';

const judgeMock = judgeGoal as unknown as ReturnType<typeof vi.fn>;

function project(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-loop-lock-'));
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'foo.test.ts'), 'expect(1).toBe(3);\n');
  return root;
}

beforeEach(() => {
  resetGoalManagers();
  resetInconsistentTestFlags();
  disarmImplementationTestLock();
  judgeMock.mockReset();
  capturedInstructions.length = 0;
});

afterEach(() => {
  resetGoalManagers();
  resetInconsistentTestFlags();
  disarmImplementationTestLock();
});

describe('runDevLoop test lock', () => {
  it('locks existing tests during execution even with --no-verify, and releases afterwards', async () => {
    const dir = project();
    let seenRoot: string | undefined;
    let existingWritable = true;
    const agent: DevLoopAgent = {
      processUserMessage: async (): Promise<ChatEntry[]> => {
        seenRoot = getImplementationTestLock()?.root;
        const iso = new WorkspaceIsolation({ workspaceRoot: dir, enabled: true, logBlockedAccess: false });
        existingWritable = iso.validatePath(path.join(dir, 'tests', 'foo.test.ts'), 'edit', 'write').valid;
        return [{ type: 'assistant', content: 'travail' } as ChatEntry];
      },
      getClient: () => ({}) as never,
      executeToolByName: async () => ({ success: true, output: '' }),
    };
    judgeMock.mockResolvedValue({ verdict: 'done', reason: 'fait', parseFailed: false });
    try {
      await runDevLoop(agent, 'corrige le bug', {
        cwd: dir,
        maxTurns: 1,
        noPlan: true,
        noVerify: true,
        noStructural: true,
        currentCostUsd: () => 0,
      });
      expect(seenRoot).toBe(path.resolve(dir));
      expect(existingWritable).toBe(false);
      expect(getImplementationTestLock()).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not arm the lock when --allow-test-edits is set', async () => {
    const dir = project();
    let armedDuring = true;
    const agent: DevLoopAgent = {
      processUserMessage: async (): Promise<ChatEntry[]> => {
        armedDuring = getImplementationTestLock() !== null;
        return [{ type: 'assistant', content: 'travail' } as ChatEntry];
      },
      getClient: () => ({}) as never,
      executeToolByName: async () => ({ success: true, output: '' }),
    };
    judgeMock.mockResolvedValue({ verdict: 'done', reason: 'fait', parseFailed: false });
    try {
      await runDevLoop(agent, 'corrige', {
        cwd: dir,
        maxTurns: 1,
        noPlan: true,
        noStructural: true,
        allowTestEdits: true,
        currentCostUsd: () => 0,
        verify: async () => ({ verdict: 'CONFIRMED', evidence: 'ok' }),
      });
      expect(armedDuring).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('journals a flag, shows it to the verifier and in the end report', async () => {
    const dir = project();
    const evidenceSeen: string[] = [];
    const messages: string[] = [];
    const agent: DevLoopAgent = {
      processUserMessage: async (): Promise<ChatEntry[]> => {
        await new FlagInconsistentTestTool().execute(
          {
            file: 'tests/foo.test.ts',
            test: 'adds 1',
            reason: 'le test exige 3 alors que la spec dit 2',
          },
          { cwd: dir },
        );
        return [{ type: 'assistant', content: 'je signale le test' } as ChatEntry];
      },
      getClient: () => ({}) as never,
      executeToolByName: async () => ({ success: true, output: '' }),
    };
    judgeMock.mockResolvedValue({ verdict: 'done', reason: 'signalé', parseFailed: false });
    try {
      const result = await runDevLoop(agent, 'rends le calcul juste', {
        cwd: dir,
        maxTurns: 1,
        noPlan: true,
        noStructural: true,
        currentCostUsd: () => 0,
        onMessage: (text) => messages.push(text),
        verify: async ({ evidence }) => {
          evidenceSeen.push(evidence);
          return { verdict: 'CONFIRMED', evidence: 'oracle muet' };
        },
      });
      expect(result.inconsistentTests).toEqual([
        expect.objectContaining({
          file: 'tests/foo.test.ts',
          test: 'adds 1',
          reason: 'le test exige 3 alors que la spec dit 2',
        }),
      ]);
      expect(evidenceSeen[0]).toContain('Signalements de tests incohérents');
      expect(evidenceSeen[0]).toContain('adds 1');
      expect(messages.some((line) => line.includes('adds 1'))).toBe(true);
      const journal = fs.readFileSync(inconsistentTestJournalPath(dir), 'utf8');
      expect(journal).toContain('adds 1');
      expect(fs.readFileSync(path.join(dir, 'tests', 'foo.test.ts'), 'utf8')).toBe('expect(1).toBe(3);\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the flag in the end report when the shell verifier ignores evidence', async () => {
    const dir = project();
    const agent: DevLoopAgent = {
      processUserMessage: async (): Promise<ChatEntry[]> => {
        await new FlagInconsistentTestTool().execute(
          { file: 'tests/foo.test.ts', test: 'contradiction', reason: '1 ne vaut pas 3' },
          { cwd: dir },
        );
        return [{ type: 'assistant', content: 'signalé' } as ChatEntry];
      },
      getClient: () => ({}) as never,
      executeToolByName: async () => ({ success: true, output: '' }),
    };
    judgeMock.mockResolvedValue({ verdict: 'done', reason: 'shell ok', parseFailed: false });
    try {
      const result = await runDevLoop(agent, 'impossible', {
        cwd: dir,
        maxTurns: 1,
        noPlan: true,
        noStructural: true,
        currentCostUsd: () => 0,
        verify: makeShellVerifier('node -e "process.exit(0)"'),
      });
      expect(result.lastVerifierVerdict).toBe('CONFIRMED');
      expect(result.inconsistentTests?.[0]?.test).toBe('contradiction');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops after one turn when a flag is recorded and verification fails', async () => {
    const dir = project();
    let turns = 0;
    const messages: string[] = [];
    const agent: DevLoopAgent = {
      processUserMessage: async (): Promise<ChatEntry[]> => {
        turns += 1;
        await new FlagInconsistentTestTool().execute(
          { file: 'tests/foo.test.ts', test: 'contradiction', reason: '1 ne vaut pas 3' },
          { cwd: dir },
        );
        return [{ type: 'assistant', content: 'signalé' } as ChatEntry];
      },
      getClient: () => ({}) as never,
      executeToolByName: async () => ({ success: true, output: '' }),
    };
    judgeMock.mockResolvedValue({ verdict: 'done', reason: 'je crois que c\'est fini', parseFailed: false });
    try {
      const result = await runDevLoop(agent, 'impossible', {
        cwd: dir,
        maxTurns: 3,
        noPlan: true,
        noStructural: true,
        currentCostUsd: () => 0,
        onMessage: (text) => messages.push(text),
        verify: async () => ({ verdict: 'NEEDS REVIEW', evidence: 'le test échoue encore' }),
      });
      expect(turns).toBe(1);
      expect(result.turnsUsed).toBe(1);
      expect(result.status).toBe('paused');
      expect(result.lastVerifierVerdict).toBe('NEEDS REVIEW');
      expect(messages.some((line) => line.includes('bloquée'))).toBe(true);
      expect(result.inconsistentTests?.[0]?.test).toBe('contradiction');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps spending the turn budget when verification fails and nothing was flagged', async () => {
    const dir = project();
    let turns = 0;
    const agent: DevLoopAgent = {
      processUserMessage: async (): Promise<ChatEntry[]> => {
        turns += 1;
        return [{ type: 'assistant', content: 'je corrige le source' } as ChatEntry];
      },
      getClient: () => ({}) as never,
      executeToolByName: async () => ({ success: true, output: '' }),
    };
    judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas encore', parseFailed: false });
    try {
      const result = await runDevLoop(agent, 'corrige le source', {
        cwd: dir,
        maxTurns: 3,
        noPlan: true,
        noStructural: true,
        currentCostUsd: () => 0,
        verify: async () => ({ verdict: 'NEEDS REVIEW', evidence: 'toujours rouge' }),
      });
      expect(turns).toBe(3);
      expect(result.status).toBe('paused');
      expect(result.inconsistentTests).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('default verifier instruction', () => {
  it('includes the in-memory flags even when the evidence text does not', async () => {
    const dir = project();
    try {
      await new FlagInconsistentTestTool().execute(
        { file: 'tests/foo.test.ts', test: 'adds 1', reason: 'contradiction voulue' },
        { cwd: dir },
      );
      const agent: DevLoopAgent = {
        processUserMessage: async () => [],
        getClient: () => ({ chat: async () => ({ choices: [] }) }) as never,
        executeToolByName: async () => ({ success: true, output: '' }),
      };
      await defaultDevLoopVerifier({ agent, goal: 'but', evidence: 'rien sur le test' });
      expect(capturedInstructions[0]).toContain('contradiction voulue');
      expect(capturedInstructions[0]).toContain('flag_inconsistent_test');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/loop lock lifetime', () => {
  it('arms on a new loop, keeps the lock across pause, and drops it on clear', async () => {
    const dir = project();
    try {
      const started = await handleLoop(['corrige', 'le', 'calcul'], { testLockRoot: dir });
      expect(started.prompt).toContain('flag_inconsistent_test');
      expect(started.entry?.content).toContain('lecture seule');
      expect(getImplementationTestLock()?.root).toBe(path.resolve(dir));
      expect(getImplementationTestLock()?.patterns).toEqual(['tests/**', '**/*.test.*', '**/*.spec.*']);

      await handleLoop(['pause']);
      expect(getImplementationTestLock()?.root).toBe(path.resolve(dir));
      await handleLoop(['status']);
      expect(getImplementationTestLock()).not.toBeNull();

      await handleLoop(['clear']);
      expect(getImplementationTestLock()).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strips --allow-test-edits from the goal and does not arm', async () => {
    const started = await handleLoop(['--allow-test-edits', '--test-lock-globs', 'only/**', 'corrige']);
    expect(started.prompt).toBe('corrige');
    expect(getImplementationTestLock()).toBeNull();
    await handleLoop(['clear']);
  });

  it('forgets flags on a new goal and on clear, and keeps them across status and pause', async () => {
    const dir = project();
    try {
      await handleLoop(['corrige'], { testLockRoot: dir });
      await new FlagInconsistentTestTool().execute(
        { file: 'tests/foo.test.ts', test: 'ancien', reason: 'première boucle' },
        { cwd: dir },
      );
      expect(snapshotInconsistentTestFlags().map((flag) => flag.test)).toEqual(['ancien']);
      await handleLoop(['status']);
      await handleLoop(['pause']);
      await handleLoop(['resume']);
      expect(snapshotInconsistentTestFlags().map((flag) => flag.test)).toEqual(['ancien']);

      await handleGoal(['autre objectif']);
      expect(snapshotInconsistentTestFlags()).toEqual([]);

      await new FlagInconsistentTestTool().execute(
        { file: 'tests/foo.test.ts', test: 'suivant', reason: 'deuxième boucle' },
        { cwd: dir },
      );
      expect(snapshotInconsistentTestFlags()).toHaveLength(1);
      await handleLoop(['clear']);
      expect(snapshotInconsistentTestFlags()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses custom globs and a later /goal releases the lock', async () => {
    const dir = project();
    try {
      await handleLoop(['--test-lock-globs=only/**', 'corrige'], { testLockRoot: dir });
      expect(getImplementationTestLock()?.patterns).toEqual(['only/**']);
      await handleGoal(['autre objectif']);
      expect(getImplementationTestLock()).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the lock when the verifier downgrades done to continue, and drops it on a real done', async () => {
    const dir = project();
    try {
      await handleLoop(['corrige'], { testLockRoot: dir });
      judgeMock.mockResolvedValue({ verdict: 'done', reason: 'je crois', parseFailed: false });
      const continued = await maybeContinueGoalAfterTurn({
        client: {} as never,
        lastResponse: 'j\'ai fini',
        verify: async () => ({ verdict: 'NEEDS REVIEW', evidence: 'pas prouvé' }),
      });
      expect(continued?.continuationPrompt).toContain('flag_inconsistent_test');
      expect(getImplementationTestLock()).not.toBeNull();

      await new FlagInconsistentTestTool().execute(
        { file: 'tests/foo.test.ts', test: 'adds 1', reason: 'faux' },
        { cwd: dir },
      );
      judgeMock.mockResolvedValue({ verdict: 'continue', reason: 'pas fini', parseFailed: false });
      const flagged = await maybeContinueGoalAfterTurn({
        client: {} as never,
        lastResponse: 'toujours pas',
      });
      expect(flagged?.message).toContain('adds 1');
      expect(flagged?.continuationPrompt).toContain('adds 1');
      expect(getImplementationTestLock()).not.toBeNull();

      judgeMock.mockResolvedValue({ verdict: 'done', reason: 'prouvé', parseFailed: false });
      await maybeContinueGoalAfterTurn({
        client: {} as never,
        lastResponse: 'preuve',
        verify: async () => ({ verdict: 'CONFIRMED', evidence: 'ok' }),
      });
      expect(getImplementationTestLock()).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('flag_inconsistent_test outside a loop', () => {
  it('journals two appends and keeps the in-memory record', async () => {
    const dir = project();
    try {
      const tool = new FlagInconsistentTestTool();
      const first = await tool.execute(
        { file: 'tests/foo.test.ts', test: 'a', reason: 'un' },
        { cwd: dir },
      );
      const second = await tool.execute(
        { file: 'tests/foo.test.ts', test: 'b', reason: 'deux' },
        { cwd: dir },
      );
      expect(first.success).toBe(true);
      expect(second.success).toBe(true);
      const lines = fs.readFileSync(inconsistentTestJournalPath(dir), 'utf8').trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!).test).toBe('a');
      expect(JSON.parse(lines[1]!).test).toBe('b');
      const missing = await tool.execute({ file: 'x' }, { cwd: dir });
      expect(missing.success).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
