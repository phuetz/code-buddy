/**
 * Chasse aux bugs 2026-11-09 — zone agent-autonomie.
 *
 * runVerificationAndSelfCorrectionLoop() annule ses éditions par
 * rollbackFiles() (src/agent/autonomous/verification-loop.ts:27-36), qui lance
 * `git checkout -- <chemin>` puis `git clean -f -- <chemin>` dans le même try.
 *
 * Le pré-vol du runner (agentic-coding-runner.ts, « dirty files outside
 * allowedPaths ») accepte un fichier sale DANS le périmètre, et la doc
 * (docs/agentic-coding-cell.md : « no hidden dirty-file reversions »,
 * « protect user work in a dirty tree ») promet de ne pas défaire le travail
 * de l'utilisateur. Le comportement correct : chaque fichier édité retrouve
 * son contenu exact d'avant le run.
 *
 * - témoin : fichier suivi propre → restauré (doit passer) ;
 * - cas A : fichier suivi avec travail non indexé → le travail doit survivre ;
 * - cas B : fichier non suivi édité → l'édition doit être annulée.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runVerificationAndSelfCorrectionLoop } from '../../src/agent/autonomous/verification-loop.js';
import { applyDeclaredEdits } from '../../src/agent/autonomous/agentic-coding-edits.js';
import type { AgenticCodingTaskContract } from '../../src/agent/autonomous/agentic-coding-contract.js';
import type { AgenticCodingEditProposalProducerDispatch } from '../../src/agent/autonomous/agentic-coding-runner.js';
import type { CodeBuddyClient } from '../../src/codebuddy/client.js';
import { removeTestDirAsync } from '../helpers/tmp.js';

const execFileAsync = promisify(execFile);

const TRACKED = 'docs/example.md';
const UNTRACKED = 'docs/new.md';

describe('rollbackFiles — restaure le contenu d\'avant le run', () => {
  let tempRoot: string;
  let repo: string;
  let taskFile: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cb-chasse-rollback-'));
    vi.stubEnv('CODEBUDDY_HOME', tempRoot);
    repo = path.join(tempRoot, 'repo');
    taskFile = path.join(tempRoot, 'task.json');
    await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
    await execFileAsync('git', ['init', '-q'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await fs.writeFile(path.join(repo, TRACKED), 'Hello Wrong content\n', 'utf8');
    await execFileAsync('git', ['add', TRACKED], { cwd: repo });
    await execFileAsync('git', ['commit', '-q', '-m', 'initial'], { cwd: repo });
    await fs.writeFile(taskFile, JSON.stringify({ allowedPaths: [TRACKED, UNTRACKED] }), 'utf8');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await removeTestDirAsync(tempRoot);
  });

  function contractFor(paths: string[]): AgenticCodingTaskContract {
    return {
      repo,
      task: 'Fix the greeting',
      allowedPaths: [TRACKED, UNTRACKED],
      verification: ['node -e "process.exit(1)"'],
      riskLevel: 'low',
      output: 'text',
      maxFilesChanged: 5,
      maxToolRounds: 5,
      memoryPolicy: 'none',
      fleetPolicy: 'none',
      edits: paths.map((p) => ({
        type: 'replace_text' as const,
        path: p,
        find: 'Hello Wrong',
        replace: 'Hello Attempt',
        expectedOccurrences: 1,
      })),
    };
  }

  function dispatchFor(): AgenticCodingEditProposalProducerDispatch {
    return {
      kind: 'agentic-coding-edit-proposal-producer-dispatch',
      generatedAt: new Date().toISOString(),
      allowedTools: [],
      disallowedActions: [],
      input: { repo, taskFile, proposalPromptFile: path.join(tempRoot, 'prompt.md') },
      output: {
        editProposalFile: path.join(tempRoot, 'edit-proposal.json'),
        reviewCommand: { executable: 'buddy', args: [] },
        schema: {},
      },
      currentState: {
        approvalState: 'draft',
        workflow: { nodeErrors: [], blockedNodeIds: [], nodes: [], edges: [] },
      },
      runPolicy: { cwd: repo, maxToolRounds: 5, mode: 'data_only_edit_proposal' },
      messages: [{ role: 'user', content: 'Generate edits.' }],
      schemaVersion: 1,
      safety: [],
      source: { repo, status: 'ready', taskFile },
    } as AgenticCodingEditProposalProducerDispatch;
  }

  function clientProposing(paths: string[]): CodeBuddyClient {
    const proposal = {
      summary: 'Retry',
      edits: paths.map((p) => ({
        type: 'replace_text',
        path: p,
        find: 'Hello Wrong',
        replace: 'Hello Attempt',
        expectedOccurrences: 1,
      })),
      risks: [],
      verificationNotes: [],
    };
    return {
      chat: vi.fn().mockResolvedValue({
        choices: [{ message: { role: 'assistant', content: '```json\n' + JSON.stringify(proposal) + '\n```' } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      }),
      getCurrentModel: () => 'gpt-4o',
    } as unknown as CodeBuddyClient;
  }

  async function runOnce(paths: string[]) {
    const contract = contractFor(paths);
    const applied = await applyDeclaredEdits(contract);
    expect(applied.map((r) => r.status)).toEqual(paths.map(() => 'applied'));
    return runVerificationAndSelfCorrectionLoop(contract, { taskFile, applyEdits: true }, dispatchFor(), clientProposing(paths), 1);
  }

  it('témoin : un fichier suivi propre retrouve son contenu commité', async () => {
    const result = await runOnce([TRACKED]);
    expect(result.status).toBe('blocked');
    expect(await fs.readFile(path.join(repo, TRACKED), 'utf8')).toBe('Hello Wrong content\n');
  });

  it('cas A : le travail non indexé d\'un fichier suivi du périmètre survit au rollback', async () => {
    await fs.writeFile(path.join(repo, TRACKED), 'Hello Wrong content\nNOTE PERSO\n', 'utf8');
    const result = await runOnce([TRACKED]);
    expect(result.status).toBe('blocked');
    expect(await fs.readFile(path.join(repo, TRACKED), 'utf8')).toBe('Hello Wrong content\nNOTE PERSO\n');
  });

  it('cas B : l\'édition d\'un fichier non suivi est annulée par le rollback', async () => {
    await fs.writeFile(path.join(repo, UNTRACKED), 'Hello Wrong untracked\n', 'utf8');
    const result = await runOnce([UNTRACKED]);
    expect(result.status).toBe('blocked');
    expect(await fs.readFile(path.join(repo, UNTRACKED), 'utf8')).toBe('Hello Wrong untracked\n');
  });
});
