import { createHash } from 'node:crypto';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import fs from 'node:fs/promises';
import * as os from 'node:os';
import { execFile, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { runVerificationAndSelfCorrectionLoop } from '../../../src/agent/autonomous/verification-loop.js';
import { loadCheckpoint, saveCheckpoint } from '../../../src/agent/autonomous/checkpoint-manager.js';
import type { AgenticCodingTaskContract } from '../../../src/agent/autonomous/agentic-coding-contract.js';
import { runDecomposedSubtasks, type AgenticCodingEditProposalProducerDispatch } from '../../../src/agent/autonomous/agentic-coding-runner.js';
import type { CodeBuddyClient } from '../../../src/codebuddy/client.js';

const execFileAsync = promisify(execFile);

describe('runVerificationAndSelfCorrectionLoop', () => {
  let tempRoot: string;
  let repoPath: string;
  let testFile: string;
  let taskFile: string;
  let oldCodeBuddyHome: string | undefined;
  const allowedPaths = ['docs/example.md'];

  beforeEach(async () => {
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codebuddy-verification-loop-')));
    oldCodeBuddyHome = process.env.CODEBUDDY_HOME;
    process.env.CODEBUDDY_HOME = tempRoot;
    repoPath = path.join(tempRoot, 'repo');
    testFile = path.join(repoPath, 'docs/example.md');
    taskFile = path.join(tempRoot, 'task.json');

    await fs.mkdir(repoPath, { recursive: true });
    await fs.mkdir(path.dirname(testFile), { recursive: true });

    // Initialize clean git repository
    await execFileAsync('git', ['init'], { cwd: repoPath });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoPath });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoPath });

    await fs.writeFile(
      taskFile,
      JSON.stringify({ allowedPaths }),
      'utf8'
    );
  });

  afterEach(async () => {
    process.env.CODEBUDDY_HOME = oldCodeBuddyHome;
    await fs.rm(tempRoot, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  });

  function getContract(repo: string): AgenticCodingTaskContract {
    return {
      repo,
      task: 'Fix the greeting in docs/example.md',
      allowedPaths,
      verification: [
        'node -e "const fs = require(\'fs\'); const content = fs.readFileSync(\'docs/example.md\', \'utf8\'); if (!content.includes(\'Hello Correct\')) throw new Error(\'Fails validation\');"'
      ],
      riskLevel: 'low',
      output: 'text',
      maxFilesChanged: 5,
      maxToolRounds: 5,
      memoryPolicy: 'none',
      fleetPolicy: 'none',
      edits: [
        {
          type: 'replace_text',
          path: 'docs/example.md',
          find: 'Hello Wrong',
          replace: 'Hello Wrong Correction Attempt',
          expectedOccurrences: 1,
        },
      ],
    };
  }

  function getDispatch(repo: string, taskPath: string): AgenticCodingEditProposalProducerDispatch {
    return {
      kind: 'agentic-coding-edit-proposal-producer-dispatch',
      generatedAt: new Date().toISOString(),
      allowedTools: ['file_read', 'rg', 'git_status'],
      disallowedActions: [],
      input: {
        repo,
        taskFile: taskPath,
        proposalPromptFile: path.join(repo, 'prompt.md'),
      },
      output: {
        editProposalFile: path.join(repo, 'edit-proposal.json'),
        reviewCommand: { executable: 'buddy', args: [] },
        schema: {},
      },
      currentState: {
        approvalState: 'draft',
        workflow: {
          nodeErrors: [],
          blockedNodeIds: [],
          nodes: [],
          edges: [],
        },
      },
      runPolicy: {
        cwd: repo,
        maxToolRounds: 5,
        mode: 'data_only_edit_proposal',
      },
      messages: [
        { role: 'user', content: 'Generate edits.' }
      ],
      schemaVersion: 1,
      safety: [],
      source: {
        repo,
        status: 'ready',
        taskFile: taskPath,
      },
    };
  }

  it('blocks an unprovable rollback before requesting a correction', async () => {
    await fs.writeFile(testFile, 'Hello Wrong content');
    const contract = getContract(repoPath);
    contract.edits[0]!.replace = '';
    const chat = vi.fn().mockRejectedValue(new Error('unexpected proposal request'));
    const client = { chat, getCurrentModel: () => 'gpt-4o' } as unknown as CodeBuddyClient;
    const result = await runVerificationAndSelfCorrectionLoop(contract, { taskFile, applyEdits: true }, getDispatch(repoPath, taskFile), client, 1);
    expect(result.reason).toContain('docs/example.md (no restorable pre-edit snapshot');
    expect(chat).not.toHaveBeenCalled();
  });

  it('removes a declared path absent at baseline but created by failed verification', async () => {
    const contract = getContract(repoPath);
    contract.verification = ["node -e \"require('fs').writeFileSync('docs/example.md', 'generated'); process.exit(1)\""];
    const client = { chat: vi.fn().mockRejectedValue(new Error('no proposal')), getCurrentModel: () => 'gpt-4o' } as unknown as CodeBuddyClient;
    const result = await runVerificationAndSelfCorrectionLoop(contract, { taskFile, applyEdits: true }, getDispatch(repoPath, taskFile), client, 1);
    expect(result.status).toBe('blocked');
    await expect(fs.stat(testFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the accepted contract when a new path fails preview', async () => {
    await fs.writeFile(testFile, 'Hello Wrong Correction Attempt content');
    const other = path.join(repoPath, 'docs/other.md');
    await fs.writeFile(other, 'user content');
    await fs.writeFile(taskFile, JSON.stringify({ allowedPaths: ['docs/example.md', 'docs/other.md'] }));
    const contract = getContract(repoPath);
    contract.allowedPaths = ['docs/example.md', 'docs/other.md'];
    const client = { chat: vi.fn().mockResolvedValue({ choices: [{ message: {
      role: 'assistant', content: JSON.stringify({ summary: 'bad preview', edits: [{
        type: 'replace_text', path: 'docs/other.md', find: 'absent', replace: 'bad', expectedOccurrences: 1,
      }], risks: [], verificationNotes: [] }),
    } }] }), getCurrentModel: () => 'gpt-4o' } as unknown as CodeBuddyClient;
    const result = await runVerificationAndSelfCorrectionLoop(contract, { taskFile, applyEdits: true }, getDispatch(repoPath, taskFile), client, 1);
    expect(result.status).toBe('blocked');
    expect(result.contract.edits).toEqual(contract.edits);
    expect(await fs.readFile(other, 'utf8')).toBe('user content');
    expect(await fs.readFile(testFile, 'utf8')).toBe('Hello Wrong content');
  });

  it('blocks a resumed proposal with a partial edit failure before running verification', async () => {
    const other = path.join(repoPath, 'docs/other.md');
    await fs.writeFile(testFile, 'Hello Wrong content');
    await fs.writeFile(other, 'user content');
    const contract = getContract(repoPath);
    contract.allowedPaths = [...allowedPaths, 'docs/other.md'];
    contract.edits.push({
      type: 'replace_text',
      path: 'docs/other.md',
      find: 'stale text',
      replace: 'replacement',
      expectedOccurrences: 1,
    });
    contract.verification = ['node -e "process.exit(0)"'];
    const runId = 'resume-partial-edit';
    const options = { taskFile, runId, resume: runId, applyEdits: true };
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    await saveCheckpoint({
      runId, options, contract, step: 'proposal_generated', timestamp: new Date().toISOString(),
      proposalHashes: {
        'docs/example.md': ['Hello Wrong content', 'Hello Wrong Correction Attempt content'].map(digest),
        'docs/other.md': ['user content', 'replacement'].map(digest),
      },
    });

    const client = {} as CodeBuddyClient;
    const result = await runVerificationAndSelfCorrectionLoop(
      contract, options, getDispatch(repoPath, taskFile), client,
    );

    expect(result).toMatchObject({ status: 'blocked', verification: [], iterations: 0 });
    expect(result.reason).toContain('docs/other.md (expected 1 occurrence(s), found 0)');
    expect(await loadCheckpoint(runId)).toMatchObject({ step: 'blocked', blockedReasons: [result.reason] });
    expect(await fs.readFile(testFile, 'utf8')).toBe('Hello Wrong content');
    expect(await fs.readFile(other, 'utf8')).toBe('user content');
  });

  it('resumes a deletion between two edits of one file and rejects later drift', async () => {
    const runId = 'resume-deletion';
    const options = { taskFile, runId, applyEdits: true };
    const contract = getContract(repoPath);
    contract.edits = [];
    await fs.writeFile(testFile, 'remove Hello Wrong');
    const edits: AgenticCodingTaskContract['edits'] = [
      { type: 'replace_text', path: 'docs/example.md', find: 'remove ', replace: '', expectedOccurrences: 1 },
      { type: 'replace_text', path: 'docs/example.md', find: 'Wrong', replace: 'Correct', expectedOccurrences: 1 },
    ];
    const chat = vi.fn().mockResolvedValue({ choices: [{ message: {
      role: 'assistant', content: JSON.stringify({ summary: 'Fix', edits, risks: [], verificationNotes: [] }),
    } }] });
    const client = { chat, getCurrentModel: () => 'gpt-4o' } as unknown as CodeBuddyClient;
    const dispatch = getDispatch(repoPath, taskFile);
    let saved: Awaited<ReturnType<typeof loadCheckpoint>> = null;
    const writeFile = fs.writeFile;
    const write = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, encoding) => {
      if (file === testFile && data === 'Hello Wrong') saved = await loadCheckpoint(runId);
      return writeFile(file, data, encoding);
    });
    try {
      const result = await runVerificationAndSelfCorrectionLoop(contract, options, dispatch, client, 1);
      expect(result.status).toBe('verified');
    } finally {
      write.mockRestore();
    }
    expect(saved).toMatchObject({ step: 'proposal_generated' });
    for (const drift of [false, true]) {
      await saveCheckpoint(saved!);
      const current = drift ? 'unrelated Hello Correct' : 'Hello Wrong';
      await fs.writeFile(testFile, current);
      // The initial contract has no edits. Only the interrupted correction can resume.
      const mismatch = await runVerificationAndSelfCorrectionLoop(
        contract, { ...options, resume: runId }, dispatch, client, 1,
      );
      expect(mismatch).toMatchObject({ status: 'blocked', verification: [] });
      expect(await fs.readFile(testFile, 'utf8')).toBe(current);
      expect(await loadCheckpoint(runId)).toEqual(saved);
      const result = await runVerificationAndSelfCorrectionLoop(
        { ...contract, edits }, { ...options, resume: runId }, dispatch, client, 1,
      );
      expect(result.status).toBe(drift ? 'blocked' : 'verified');
      if (drift) expect(result.verification).toEqual([]);
      expect(await fs.readFile(testFile, 'utf8')).toBe(drift ? current : 'Hello Correct');
    }
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it.each(['initial', 'corrected', 'truncated'])('gives the model the write error from the %s proposal', async (stage) => {
    const contract = getContract(repoPath);
    if (stage !== 'corrected') contract.edits = [];
    await fs.writeFile(testFile, stage === 'corrected' ? 'Hello Wrong Correction Attempt' : 'Hello Wrong');
    const writeFile = fs.writeFile;
    const write = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      if (file === testFile && data === 'Hello Write Failure') {
        if (stage === 'truncated') await writeFile(file, 'Hello W', options);
        throw new Error('test write refused');
      }
      return writeFile(file, data, options);
    });
    syncBuiltinESMExports();
    const proposal = (replace: string) => ({ choices: [{ message: {
      role: 'assistant', content: JSON.stringify({ summary: 'Fix greeting', edits: [{
        type: 'replace_text', path: 'docs/example.md', find: 'Hello Wrong', replace, expectedOccurrences: 1,
      }], risks: [], verificationNotes: [] }),
    } }] });
    const chat = vi.fn()
      .mockResolvedValueOnce(proposal('Hello Write Failure'))
      .mockResolvedValueOnce(proposal('Hello Correct'));
    const client = { chat, getCurrentModel: () => 'gpt-4o' } as unknown as CodeBuddyClient;

    try {
      const result = await runVerificationAndSelfCorrectionLoop(
        contract, { taskFile, applyEdits: true }, getDispatch(repoPath, taskFile), client, 2,
      );
      expect(chat).toHaveBeenCalledTimes(2);
      expect(chat.mock.calls[1]?.[0]).toContainEqual(expect.objectContaining({
        content: expect.stringContaining('docs/example.md (test write refused)'),
      }));
      expect(result.status).toBe('verified');
      expect(await fs.readFile(testFile, 'utf8')).toBe('Hello Correct');
    } finally {
      write.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('returns immediately if verification passes on first try', async () => {
    // Write correct greeting and commit it to make it clean
    await fs.writeFile(testFile, 'Hello Correct content', 'utf8');
    await execFileAsync('git', ['add', 'docs/example.md'], { cwd: repoPath });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: repoPath });

    const contract = getContract(repoPath);
    const dispatch = getDispatch(repoPath, taskFile);

    // Inject a client so the loop does not call detectProviderFromEnv(), which
    // throws "No LLM provider configuration found" on CI runners that have no
    // API keys. Verification passes on the first try, so the client is never
    // actually used (chat would fail the test loudly if it were).
    const chat = vi.fn(() => {
      throw new Error('chat must not be called when verification passes on first try');
    });
    const mockClient = {
      chat,
      getCurrentModel: () => 'gpt-4o',
    } as unknown as CodeBuddyClient;

    const result = await runVerificationAndSelfCorrectionLoop(
      {
        ...contract,
        edits: [], // No edits needed, already correct
      },
      { taskFile, applyEdits: true },
      dispatch,
      mockClient
    );

    expect(result.status).toBe('verified');
    expect(result.iterations).toBe(0);
    expect(result.verification[0].status).toBe('passed');
  });

  it('runs only the checks written in advance, word for word, and never a refused one', async () => {
    const marker = path.join(tempRoot, 'MODEL_RAN');
    const proposed = `node -e "require('fs').writeFileSync('${marker.replace(/\\/g, '/')}', 'x')"`;
    const written = 'node -e "process.exit(0)"';
    const contract = { ...getContract(repoPath), verification: [written], edits: [] };
    const dispatch = getDispatch(repoPath, taskFile);
    const statuses = async (verification: string[], operatorVerification?: string[]) =>
      (await runVerificationAndSelfCorrectionLoop({ ...contract, verification },
        { taskFile, applyEdits: false, operatorVerification }, dispatch)).verification.map(result => result.status);
    expect(await statuses([written])).toEqual(['passed']);
    expect(await statuses([proposed, 'git --version', written], [written])).toEqual(['blocked', 'blocked', 'passed']);
    expect(await statuses(['shutdown now', 'cat .env.local'])).toEqual(['blocked', 'blocked']);

    // The checks of a subtask come from the model. The whole task does not lend them its authority.
    const report = await runDecomposedSubtasks(contract, { taskFile, runVerification: true, runId: 'subtask-checks' },
      [{ ...contract, verification: [proposed] }]);
    expect(report.status).toBe('blocked');
    expect(await loadCheckpoint('subtask-checks')).toBeNull();
    const authorized = await runDecomposedSubtasks(contract,
      { taskFile, applyEdits: true, runVerification: true, runId: 'subtask-checks' },
      [{ ...contract, verification: [proposed] }]);
    expect(authorized.status).toBe('blocked');
    expect(authorized.verification[0]?.status).toBe('blocked');
    await expect(fs.stat(marker)).rejects.toThrow();
  });

  it('runs a make target written in advance, and blocks the same target otherwise', async ctx => {
    if (spawnSync('make', ['--version']).status !== 0) return ctx.skip('make absent');
    await fs.writeFile(path.join(repoPath, 'Makefile'), 'check:\n\t@echo checked\n');
    const contract = { ...getContract(repoPath), verification: ['make check'], edits: [] };
    const statuses = async (operatorVerification?: string[]) => (await runVerificationAndSelfCorrectionLoop(contract,
      { taskFile, applyEdits: false, operatorVerification }, getDispatch(repoPath, taskFile))).verification.map(result => result.status);
    expect(await statuses(['make check'])).toEqual(['passed']);
    expect(await statuses([])).toEqual(['blocked']);
  });

  it('runs loop and corrects edit proposal from wrong to correct', async () => {
    // Write initial wrong greeting and commit it so we have a clean baseline
    await fs.writeFile(testFile, 'Hello Wrong content', 'utf8');
    await execFileAsync('git', ['add', 'docs/example.md'], { cwd: repoPath });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: repoPath });

    const contract = getContract(repoPath);
    const dispatch = getDispatch(repoPath, taskFile);

    // Mock client:
    // Chat call will return a correct edit proposal on the second round
    const chat = vi.fn().mockResolvedValue({
      choices: [
        {
          message: {
            role: 'assistant',
            content: '```json\n{\n  "summary": "Fix correctly",\n  "edits": [\n    {\n      "type": "replace_text",\n      "path": "docs/example.md",\n      "find": "Hello Wrong",\n      "replace": "Hello Correct",\n      "expectedOccurrences": 1\n    }\n  ],\n  "risks": [],\n  "verificationNotes": []\n}\n```',
          },
        },
      ],
    });
    const mockClient = {
      chat,
      getCurrentModel: () => 'gpt-4o',
    } as unknown as CodeBuddyClient;

    const result = await runVerificationAndSelfCorrectionLoop(
      contract,
      { taskFile, applyEdits: true },
      dispatch,
      mockClient,
      2
    );

    expect(result.status).toBe('verified');
    expect(result.iterations).toBe(1);
    expect(result.verification[0].status).toBe('passed');
    const chatMessages = chat.mock.calls[0]?.[0] as Array<{ content: string; role: string }>;
    expect(chatMessages.some((message) => message.content.includes('Mode: self-correction'))).toBe(true);
    expect(chatMessages.some((message) => message.content.includes('Protect user work'))).toBe(true);

    const updatedContent = await fs.readFile(testFile, 'utf8');
    expect(updatedContent).toBe('Hello Correct content');
  });

  it('returns blocked when max iterations exceeded and rolls back edits', async () => {
    // Write initial wrong greeting and commit it
    await fs.writeFile(testFile, 'Hello Wrong content', 'utf8');
    await execFileAsync('git', ['add', 'docs/example.md'], { cwd: repoPath });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: repoPath });

    const contract = getContract(repoPath);
    const dispatch = getDispatch(repoPath, taskFile);

    // Mock client: keeps returning a proposal that replaces Wrong with Broken, which still fails the test.
    const mockClient = {
      chat: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              role: 'assistant',
              content: '```json\n{\n  "summary": "Fix incorrectly again",\n  "edits": [\n    {\n      "type": "replace_text",\n      "path": "docs/example.md",\n      "find": "Hello Wrong",\n      "replace": "Hello Broken",\n      "expectedOccurrences": 1\n    }\n  ],\n  "risks": [],\n  "verificationNotes": []\n}\n```',
            },
          },
        ],
      }),
      getCurrentModel: () => 'gpt-4o',
    } as unknown as CodeBuddyClient;

    const result = await runVerificationAndSelfCorrectionLoop(
      contract,
      { taskFile, applyEdits: true },
      dispatch,
      mockClient,
      2 // max iterations = 2
    );

    expect(result.status).toBe('blocked');
    expect(result.iterations).toBe(2);
    expect(result.reason).toContain('Maximum iterations (2) reached');

    // Verify files were rolled back
    const fileContent = await fs.readFile(testFile, 'utf8');
    expect(fileContent).toBe('Hello Wrong content');
  });

  it('saves a blocked checkpoint with resume reason when max iterations are exhausted', async () => {
    await fs.writeFile(testFile, 'Hello Wrong content', 'utf8');
    await execFileAsync('git', ['add', 'docs/example.md'], { cwd: repoPath });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: repoPath });

    const contract = getContract(repoPath);
    const dispatch = getDispatch(repoPath, taskFile);

    const mockClient = {
      chat: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              role: 'assistant',
              content: '```json\n{\n  "summary": "Fix incorrectly again",\n  "edits": [\n    {\n      "type": "replace_text",\n      "path": "docs/example.md",\n      "find": "Hello Wrong",\n      "replace": "Hello Broken",\n      "expectedOccurrences": 1\n    }\n  ],\n  "risks": [],\n  "verificationNotes": []\n}\n```',
            },
          },
        ],
      }),
      getCurrentModel: () => 'gpt-4o',
    } as unknown as CodeBuddyClient;

    const result = await runVerificationAndSelfCorrectionLoop(
      contract,
      { taskFile, applyEdits: true, runId: 'blocked-loop-run' },
      dispatch,
      mockClient,
      1,
    );

    expect(result.status).toBe('blocked');
    const checkpoint = await loadCheckpoint('blocked-loop-run');
    expect(checkpoint?.step).toBe('blocked');
    expect(checkpoint?.blockedReasons?.[0]).toContain('Maximum iterations (1) reached');
    expect(checkpoint?.verification?.[0]).toEqual(expect.objectContaining({ status: 'failed' }));
  });

  it('uses options.maxIterations as the loop budget when provided', async () => {
    await fs.writeFile(testFile, 'Hello Wrong content', 'utf8');
    await execFileAsync('git', ['add', 'docs/example.md'], { cwd: repoPath });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: repoPath });

    const contract = getContract(repoPath);
    const dispatch = getDispatch(repoPath, taskFile);

    const mockClient = {
      chat: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              role: 'assistant',
              content: '```json\n{\n  "summary": "Fix incorrectly again",\n  "edits": [\n    {\n      "type": "replace_text",\n      "path": "docs/example.md",\n      "find": "Hello Wrong",\n      "replace": "Hello Broken",\n      "expectedOccurrences": 1\n    }\n  ],\n  "risks": [],\n  "verificationNotes": []\n}\n```',
            },
          },
        ],
      }),
      getCurrentModel: () => 'gpt-4o',
    } as unknown as CodeBuddyClient;

    const result = await runVerificationAndSelfCorrectionLoop(
      contract,
      { taskFile, applyEdits: true, maxIterations: 1 },
      dispatch,
      mockClient,
    );

    expect(result.status).toBe('blocked');
    expect(result.iterations).toBe(1);
    expect(result.reason).toContain('Maximum iterations (1) reached');
  });

  it('returns blocked before work starts when loop budget options are invalid', async () => {
    const contract = getContract(repoPath);
    const dispatch = getDispatch(repoPath, taskFile);

    const invalidIterations = await runVerificationAndSelfCorrectionLoop(
      contract,
      { taskFile, applyEdits: true, maxIterations: 0, runId: 'invalid-iterations-run' },
      dispatch,
    );

    expect(invalidIterations.status).toBe('blocked');
    expect(invalidIterations.reason).toContain('maxIterations must be a positive integer');
    expect((await loadCheckpoint('invalid-iterations-run'))?.step).toBe('blocked');

    const invalidCost = await runVerificationAndSelfCorrectionLoop(
      contract,
      { taskFile, applyEdits: true, maxCostUsd: Number.NaN },
      dispatch,
    );

    expect(invalidCost.status).toBe('blocked');
    expect(invalidCost.reason).toContain('maxCostUsd must be a finite non-negative number');
  });

  it('returns blocked when cost limit is exceeded', async () => {
    // Write initial wrong greeting and commit it
    await fs.writeFile(testFile, 'Hello Wrong content', 'utf8');
    await execFileAsync('git', ['add', 'docs/example.md'], { cwd: repoPath });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: repoPath });

    const contract = getContract(repoPath);
    const dispatch = getDispatch(repoPath, taskFile);

    // Mock client that returns a proposal, but we'll set the cost limit to a very small amount
    const mockClient = {
      chat: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              role: 'assistant',
              content: '```json\n{\n  "summary": "Fix incorrectly again",\n  "edits": [\n    {\n      "type": "replace_text",\n      "path": "docs/example.md",\n      "find": "Hello Wrong",\n      "replace": "Hello Broken",\n      "expectedOccurrences": 1\n    }\n  ],\n  "risks": [],\n  "verificationNotes": []\n}\n```',
            },
          },
        ],
        usage: {
          prompt_tokens: 100000,
          completion_tokens: 100000,
        }
      }),
      getCurrentModel: () => 'gpt-4o',
    } as unknown as CodeBuddyClient;

    const result = await runVerificationAndSelfCorrectionLoop(
      contract,
      { taskFile, applyEdits: true, maxCostUsd: 0.00001 }, // setting extremely low cost limit
      dispatch,
      mockClient,
      2
    );

    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('Cost budget');
    
    // Verify files were rolled back
    const fileContent = await fs.readFile(testFile, 'utf8');
    expect(fileContent).toBe('Hello Wrong content');
  });

  it('retries on proposal validation errors and returns blocked with reason when limit is reached', async () => {
    // Write initial wrong greeting and commit it
    await fs.writeFile(testFile, 'Hello Wrong content', 'utf8');
    await execFileAsync('git', ['add', 'docs/example.md'], { cwd: repoPath });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: repoPath });

    const contract = getContract(repoPath);
    const dispatch = getDispatch(repoPath, taskFile);

    // Mock client: returns an invalid JSON (non-JSON text) which fails validation
    const mockClient = {
      chat: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'I am unable to fix this verification failure because it is a hardcoded error.',
            },
          },
        ],
      }),
      getCurrentModel: () => 'gpt-4o',
    } as unknown as CodeBuddyClient;

    const result = await runVerificationAndSelfCorrectionLoop(
      contract,
      { taskFile, applyEdits: true },
      dispatch,
      mockClient,
      2
    );

    expect(result.status).toBe('blocked');
    expect(result.iterations).toBe(2);
    expect(result.reason).toContain('Maximum iterations (2) reached');
    expect(result.reason).toContain('Last proposal validation error');
    expect(result.reason).toContain('Failed to parse LLM response as JSON');

    // Verify files were rolled back
    const fileContent = await fs.readFile(testFile, 'utf8');
    expect(fileContent).toBe('Hello Wrong content');
  });
});
