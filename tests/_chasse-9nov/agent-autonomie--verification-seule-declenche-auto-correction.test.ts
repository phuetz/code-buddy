/**
 * Chasse aux bogues du 2026-11-09 — reproduction.
 *
 * Défaut affirmé : `runVerificationAndSelfCorrectionLoop`
 * (src/agent/autonomous/verification-loop.ts:221) ne s'arrête après la
 * vérification que si `options.applyEdits === false`. La CLI
 * (src/commands/cli/autonomous-code-command.ts:2268) transmet `undefined`
 * quand `--apply-edits` est absent, et le runner passe ses options brutes
 * (agentic-coding-runner.ts:5904). Une exécution `--run-verification` seule
 * dont la vérification échoue demande donc une proposition au LLM puis
 * l'applique ; sans fournisseur, l'exception de résolution (l.118) est
 * étiquetée « Self-improvement execution failed » et les résultats de
 * vérification sont perdus.
 *
 * Ce test affirme le comportement CORRECT documenté
 * (docs/agentic-coding-cell.md:907 : les remplacements ne s'appliquent
 * « only when --apply-edits is provided ») : statut `verification_failed`,
 * résultat `failed` conservé, aucun client LLM résolu ni appelé, aucune
 * écriture.
 *
 * `createAuxiliaryClient` est simulé dans les deux cas : aucun appel réseau,
 * et le test ne dépend pas des clés présentes sur la machine.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeBuddyClient } from '../../src/codebuddy/client.js';
import { removeTestDirAsync } from '../helpers/tmp.js';

const fakeChat = vi.fn();
const createAuxiliaryClientMock = vi.fn<(role: string) => CodeBuddyClient | null>();

vi.mock('../../src/providers/auxiliary-llm.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/providers/auxiliary-llm.js')>();
  return {
    ...actual,
    createAuxiliaryClient: (role: string) => createAuxiliaryClientMock(role),
  };
});

vi.mock('../../src/agent/autonomous/agentic-coding-edits.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/autonomous/agentic-coding-edits.js')>();
  return {
    ...actual,
    applyDeclaredEdits: vi.fn(actual.applyDeclaredEdits),
  };
});

const { runAgenticCodingCell } = await import('../../src/agent/autonomous/agentic-coding-runner.js');
const { applyDeclaredEdits } = await import('../../src/agent/autonomous/agentic-coding-edits.js');

const execFileAsync = promisify(execFile);

const FAILING_COMMAND = 'node -e "process.exit(1)"';

const LLM_PROPOSAL = [
  '```json',
  JSON.stringify({
    summary: 'Rewrite the note',
    edits: [
      {
        type: 'replace_text',
        path: 'docs/note.md',
        find: 'before',
        replace: 'written-by-llm',
        expectedOccurrences: 1,
      },
    ],
    risks: [],
    verificationNotes: [],
  }),
  '```',
].join('\n');

let tempRoot: string;
let oldRunsDir: string | undefined;

async function createCommittedRepo(): Promise<string> {
  const repo = path.join(tempRoot, 'repo');
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  await execFileAsync('git', ['init'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
  await fs.writeFile(path.join(repo, 'docs', 'note.md'), 'before\n', 'utf8');
  await execFileAsync('git', ['add', path.join('docs', 'note.md')], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: repo });
  return repo;
}

async function writeTask(repo: string): Promise<string> {
  const taskFile = path.join(tempRoot, 'task.json');
  await fs.writeFile(
    taskFile,
    JSON.stringify({
      repo,
      task: 'Check the note.',
      allowedPaths: ['docs/...'],
      verification: [FAILING_COMMAND],
      riskLevel: 'low',
    }, null, 2),
    'utf8',
  );
  return taskFile;
}

describe('autonomous-code --run-verification sans --apply-edits', () => {
  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cb-chasse-verif-seule-'));
    oldRunsDir = process.env.CODEBUDDY_RUNS_DIR;
    process.env.CODEBUDDY_RUNS_DIR = path.join(tempRoot, 'runs');
    fakeChat.mockReset();
    fakeChat.mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: LLM_PROPOSAL } }],
    });
    createAuxiliaryClientMock.mockReset();
    vi.mocked(applyDeclaredEdits).mockClear();
  });

  afterEach(async () => {
    if (oldRunsDir === undefined) {
      delete process.env.CODEBUDDY_RUNS_DIR;
    } else {
      process.env.CODEBUDDY_RUNS_DIR = oldRunsDir;
    }
    await removeTestDirAsync(tempRoot);
  });

  it('avec un fournisseur configuré : aucun appel LLM, aucune écriture, verification_failed', async () => {
    createAuxiliaryClientMock.mockReturnValue({
      chat: fakeChat,
      getCurrentModel: () => 'gpt-4o',
    } as unknown as CodeBuddyClient);
    const repo = await createCommittedRepo();
    const taskFile = await writeTask(repo);

    // Options exactement comme la CLI les construit sans --apply-edits.
    const report = await runAgenticCodingCell({
      applyEdits: undefined,
      runVerification: true,
      taskFile,
    });

    // Le vrai applyDeclaredEdits est enveloppé : on lit ce qu'il a réellement écrit.
    const applyResults = (await Promise.all(
      vi.mocked(applyDeclaredEdits).mock.results.map((entry) => entry.value),
    )).flat() as Array<{ path: string; status: string }>;
    expect({
      llmCalls: fakeChat.mock.calls.length,
      appliedWrites: applyResults.filter((entry) => entry.status === 'applied').map((entry) => entry.path),
    }).toEqual({ llmCalls: 0, appliedWrites: [] });
    expect(report.status).toBe('verification_failed');
    expect(report.verification).toEqual([
      expect.objectContaining({ command: FAILING_COMMAND, status: 'failed' }),
    ]);
    expect(await fs.readFile(path.join(repo, 'docs', 'note.md'), 'utf8')).toBe('before\n');
  });

  it('sans fournisseur : résultat de vérification conservé, pas de blocage « Self-improvement »', async () => {
    createAuxiliaryClientMock.mockReturnValue(null);
    const repo = await createCommittedRepo();
    const taskFile = await writeTask(repo);

    const report = await runAgenticCodingCell({ runVerification: true, taskFile });

    expect({
      status: report.status,
      blockedReasons: report.blockedReasons,
      verification: report.verification.map((entry) => ({ command: entry.command, status: entry.status })),
    }).toEqual({
      status: 'verification_failed',
      blockedReasons: [],
      verification: [{ command: FAILING_COMMAND, status: 'failed' }],
    });
  });
});
