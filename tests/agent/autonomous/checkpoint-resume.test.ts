import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runAgenticCodingCell } from '../../../src/agent/autonomous/agentic-coding-runner.js';
import { loadCheckpoint, saveCheckpoint } from '../../../src/agent/autonomous/checkpoint-manager.js';
import type { AgenticCodingTaskContract } from '../../../src/agent/autonomous/agentic-coding-contract.js';
import { removeTestDirAsync } from '../../helpers/tmp.js';

const hashes = (...states: string[]) => states.map(text => createHash('sha256').update(text).digest('hex'));
const execFileAsync = promisify(execFile);

describe('runner checkpoint resume', () => {
  let tempRoot: string;
  let oldHome: string | undefined;
  let oldGrokKey: string | undefined;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codebuddy-checkpoint-resume-'));
    oldHome = process.env.CODEBUDDY_HOME;
    process.env.CODEBUDDY_HOME = tempRoot;
    // The verification/self-correction loop resolves an LLM client up front and
    // throws "No LLM provider configuration found" when none is detected. CI
    // runners have no API keys, so pin a dummy provider key to make detection
    // deterministic. Verification here passes before any LLM call, so the client
    // is constructed but never invoked — no network.
    oldGrokKey = process.env.GROK_API_KEY;
    process.env.GROK_API_KEY = 'test-dummy-key-not-used';
  });

  afterEach(async () => {
    process.env.CODEBUDDY_HOME = oldHome;
    if (oldGrokKey === undefined) {
      delete process.env.GROK_API_KEY;
    } else {
      process.env.GROK_API_KEY = oldGrokKey;
    }
    // Retry: Windows may still hold a handle on just-closed files (AV/indexer).
    await removeTestDirAsync(tempRoot);
  });

  async function createTempGitRepo(): Promise<string> {
    const repo = await fs.mkdtemp(path.join(tempRoot, 'repo-'));
    await execFileAsync('git', ['init'], { cwd: repo });
    return repo;
  }

  const getContract = (repo: string): AgenticCodingTaskContract => ({
    repo,
    task: 'Resuming task test',
    allowedPaths: ['docs/...'],
    verification: ['node -e "console.log(\'verifying\')"'],
    riskLevel: 'low',
    edits: [{
      type: 'replace_text',
      path: 'docs/note.md',
      find: 'original text',
      replace: 'new text',
      expectedOccurrences: 1,
    }],
    maxFilesChanged: 5,
    maxToolRounds: 5,
    memoryPolicy: 'none',
    fleetPolicy: 'none',
  });

  it.each([
    ['verified', 'new text', true],
    ['blocked', 'undone by the user', true],
    ['blocked', 'new text', false],
  ] as const)('reports %s when resuming from verified state over "%s" (fingerprints=%s)', async (status, text, proven) => {
    const repo = await createTempGitRepo();
    const contract = getContract(repo);
    await fs.mkdir(path.join(repo, 'docs'));
    await fs.writeFile(path.join(repo, 'docs/note.md'), text);

    await saveCheckpoint({
      runId: 'resume-verified-run',
      step: 'verified',
      timestamp: new Date().toISOString(),
      options: { taskFile: 'task.json' },
      contract,
      proposalHashes: proven ? { 'docs/note.md': hashes('original text', 'new text') } : undefined,
    });

    const report = await runAgenticCodingCell({
      resume: 'resume-verified-run',
    });

    expect(report.status).toBe(status);
    expect(await fs.readFile(path.join(repo, 'docs/note.md'), 'utf8')).toBe(text);
  });

  it('returns blocked report immediately when resuming from blocked state', async () => {
    const repo = await createTempGitRepo();
    const contract = getContract(repo);
    const reason = 'Maximum iterations (2) reached without passing verification.';

    await saveCheckpoint({
      runId: 'resume-blocked-run',
      step: 'blocked',
      timestamp: new Date().toISOString(),
      options: { taskFile: 'task.json', applyEdits: true, runVerification: true },
      contract,
      blockedReasons: [reason],
      verification: [{
        command: 'npm test -- tests/example.test.ts',
        status: 'failed',
        exitCode: 1,
        stdout: '',
        stderr: 'failed',
      }],
    });

    const report = await runAgenticCodingCell({
      resume: 'resume-blocked-run',
    });

    expect(report.status).toBe('blocked');
    expect(report.autoExecutable).toBe(false);
    expect(report.blockedReasons).toEqual([reason]);
    expect(report.editResults).toEqual([]);
    expect(report.verification).toEqual([
      expect.objectContaining({ status: 'failed' }),
    ]);
  });

  it.each([
    ['new text', true],
    ['completely different text', true],
    ['new text', false],
  ])('never writes when resuming from applied state over "%s" (fingerprints=%s)', async (text, proven) => {
    const repo = await createTempGitRepo();
    const docPath = path.join(repo, 'docs');
    await fs.mkdir(docPath, { recursive: true });
    await fs.writeFile(path.join(docPath, 'note.md'), text, 'utf8');

    const contract = getContract(repo);

    await saveCheckpoint({
      runId: 'resume-applied-run',
      step: 'applied',
      timestamp: new Date().toISOString(),
      options: { taskFile: 'task.json', applyEdits: true, runVerification: true },
      contract,
      proposalHashes: proven ? { 'docs/note.md': hashes('original text', 'new text') } : undefined,
    });

    const report = await runAgenticCodingCell({
      resume: 'resume-applied-run',
      runVerification: true,
      applyEdits: true,
    });

    const present = proven && text === 'new text';
    expect(report.status).toBe(present ? 'verified' : 'blocked');
    expect(report.editResults).toEqual([
      expect.objectContaining({ path: 'docs/note.md', status: present ? 'applied' : 'failed' }),
    ]);
    if (!present) expect(report.blockedReasons.join(' ')).toContain('docs/note.md');
    expect((await loadCheckpoint('resume-applied-run'))?.step).toBe(present ? 'verified' : 'applied');
    
    // Verify the file was NOT modified
    const fileContent = await fs.readFile(path.join(docPath, 'note.md'), 'utf8');
    expect(fileContent).toBe(text);
  });

  it('applies edits and runs verification when resuming from proposal_generated state', async () => {
    const repo = await createTempGitRepo();
    const docPath = path.join(repo, 'docs');
    await fs.mkdir(docPath, { recursive: true });
    await fs.writeFile(path.join(docPath, 'note.md'), 'original text', 'utf8');

    const contract = getContract(repo);

    await saveCheckpoint({
      runId: 'resume-proposal-generated-run',
      proposalHashes: { 'docs/note.md': hashes('original text', 'new text') },
      step: 'proposal_generated',
      timestamp: new Date().toISOString(),
      options: { taskFile: 'task.json', previewEdits: true, applyEdits: true, runVerification: true },
      contract,
    });

    const report = await runAgenticCodingCell({
      resume: 'resume-proposal-generated-run',
      previewEdits: true,
      applyEdits: true,
      runVerification: true,
    });

    expect(report.status).toBe('verified');
    expect(report.editPreviews).toEqual([
      expect.objectContaining({ path: 'docs/note.md', status: 'previewed' })
    ]);
    expect(report.editResults).toEqual([
      expect.objectContaining({ path: 'docs/note.md', status: 'applied' })
    ]);
    
    // Verify the file was indeed modified (since we resume from proposal_generated, we apply edits)
    const fileContent = await fs.readFile(path.join(docPath, 'note.md'), 'utf8');
    expect(fileContent).toBe('new text');
  });

  it.each([
    [true, 2], [true, 1], [false, 0], [false, 1], [false, 2],
  ] as const)('finishes interrupted edits (verify=%s, written=%s)', async (runVerification, written) => {
    const repo = await createTempGitRepo();
    const contract = getContract(repo);
    const runId = 'interrupted';
    await fs.mkdir(path.join(repo, 'docs'));
    contract.edits = ['a', 'b'].map(name => ({
      type: 'replace_text', path: `docs/${name}.md`, find: 'old', replace: 'new', expectedOccurrences: 2,
    }));
    for (const [i, edit] of contract.edits.entries()) {
      await fs.writeFile(path.join(repo, edit.path), i < written ? 'new, new' : 'old, old');
    }
    const options = { runId, taskFile: 'task.json', applyEdits: true, runVerification };
    const proposalHashes = Object.fromEntries(contract.edits.map(edit => [edit.path, hashes('old, old', 'new, new')]));
    await saveCheckpoint({ runId, options, contract, proposalHashes, step: 'proposal_generated', timestamp: new Date().toISOString() });
    const report = await runAgenticCodingCell({ resume: runId, applyEdits: true });
    expect(report.status).toBe(runVerification ? 'verified' : 'edited');
    for (const edit of contract.edits) {
      expect(await fs.readFile(path.join(repo, edit.path), 'utf8')).toBe('new, new');
    }
    expect(report.editResults).toEqual(contract.edits.map(edit => ({
      path: edit.path, status: 'applied', occurrences: 2,
    })));
    expect((await loadCheckpoint(runId))?.step).toBe(runVerification ? 'verified' : 'applied');
  });

  describe.each([true, false])('legacy proposal (verify=%s)', runVerification => {
    const long = 'x = 1; // provisoire';
    const short = 'x = 1;';
    it.each([
      ['undated, before writing', long, 1],
      ['already written', short, 1],
      ['undated, repeated', long + '\n' + long, 2],
      ['undated, user notes', 'note\n' + long, 1],
      ['partial', long + '\n' + short, 2],
      ['extra occurrence', long + '\n' + long, 1],
      ['mixed forms', long + '\n' + short, 1],
      ['user changed target', 'x = 2; // provisoire', 1],
    ] as const)('handles shortening: %s', async (_, input, expectedOccurrences) => {
      const repo = await createTempGitRepo();
      const contract = getContract(repo);
      const runId = 'legacy-shortening';
      const file = path.join(repo, 'docs/note.md');
      await fs.mkdir(path.dirname(file));
      await fs.writeFile(file, input);
      contract.edits = [{ ...contract.edits[0]!, find: long, replace: short, expectedOccurrences }];
      const options = { runId, taskFile: 'task.json', applyEdits: true, runVerification };
      await saveCheckpoint({ runId, options, contract, step: 'proposal_generated', timestamp: new Date().toISOString() });

      const report = await runAgenticCodingCell({ resume: runId, applyEdits: true });
      expect(report.status).toBe('blocked');
      expect(await fs.readFile(file, 'utf8')).toBe(input);
      expect(report.verification).toEqual([]);
      expect(report.editResults).toEqual([]);
      expect((await loadCheckpoint(runId))?.step).toBe('blocked');
    });
  });

  it.each([true, false])('blocks an old file without fingerprints (verify=%s)', async runVerification => {
    const repo = await createTempGitRepo();
    const contract = getContract(repo);
    const runId = 'legacy-dated';
    const file = path.join(repo, 'docs/note.md');
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, 'x = 1; // provisoire\nx = 1;\n');
    contract.edits = [{ ...contract.edits[0]!, find: 'x = 1; // provisoire', replace: 'x = 1;' }];
    await new Promise(resolve => setTimeout(resolve, 2_200));
    const options = { taskFile: 'task.json', applyEdits: true, runVerification };
    await saveCheckpoint({ runId, options, contract, step: 'proposal_generated', timestamp: new Date().toISOString() });

    const report = await runAgenticCodingCell({ resume: runId, applyEdits: true });
    expect(report.status).toBe('blocked');
    expect((await loadCheckpoint(runId))?.step).toBe('blocked');
    expect(await fs.readFile(file, 'utf8')).toBe('x = 1; // provisoire\nx = 1;\n');
  });

  it.each([
    // The last edit may already have removed one pair of brackets.
    ['ready [value]'],
    ['pending [value]'],
    ['ready value'],
    ['ready [value] value'],
  ] as const)('checks shortening after a completed edit in the same file: %s', async (input) => {
    const repo = await createTempGitRepo();
    const contract = getContract(repo);
    const runId = 'legacy-prefix';
    const file = path.join(repo, 'docs/note.md');
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, input);
    const edit = contract.edits[0]!;
    contract.edits = [
      { ...edit, find: 'pending', replace: 'ready' },
      { ...edit, find: '[value]', replace: 'value' },
    ];
    const options = { runId, taskFile: 'task.json', applyEdits: true, runVerification: true };
    await saveCheckpoint({ runId, options, contract, step: 'proposal_generated', timestamp: new Date().toISOString() });

    const report = await runAgenticCodingCell({ resume: runId, applyEdits: true });
    expect(report.status).toBe('blocked');
    expect(await fs.readFile(file, 'utf8')).toBe(input);
  });

  it.each([true, false])('rejects an incomplete replacement count (verify=%s)', async runVerification => {
    const repo = await createTempGitRepo();
    const contract = getContract(repo);
    const runId = 'wrong-count';
    await fs.mkdir(path.join(repo, 'docs'));
    const file = path.join(repo, 'docs/note.md');
    await fs.writeFile(file, 'new text');
    contract.edits[0]!.expectedOccurrences = 2;
    const options = { runId, taskFile: 'task.json', applyEdits: true, runVerification };
    await saveCheckpoint({ runId, options, contract, step: 'proposal_generated', timestamp: new Date().toISOString() });
    const report = await runAgenticCodingCell({ resume: runId, applyEdits: true });
    expect(report.status).toBe('blocked');
    expect(report.verification).toEqual([]);
    expect(report.editResults).toEqual([]);
    expect(await fs.readFile(file, 'utf8')).toBe('new text');
  });

  it.each([true, false])('resumes declared edits from initialized state only with fingerprints (%s)', async proven => {
    const repo = await createTempGitRepo();
    const docPath = path.join(repo, 'docs');
    await fs.mkdir(docPath, { recursive: true });
    await fs.writeFile(path.join(docPath, 'note.md'), 'original text', 'utf8');

    const contract = getContract(repo);

    await saveCheckpoint({
      runId: 'resume-initialized-run',
      step: 'initialized',
      timestamp: new Date().toISOString(),
      options: { taskFile: 'task.json', previewEdits: true, applyEdits: true, runVerification: true },
      contract,
      proposalHashes: proven ? { 'docs/note.md': hashes('original text', 'new text') } : undefined,
    });

    const report = await runAgenticCodingCell({
      resume: 'resume-initialized-run',
      previewEdits: true,
      applyEdits: true,
      runVerification: true,
    });

    expect(report.status).toBe(proven ? 'verified' : 'blocked');
    const fileContent = await fs.readFile(path.join(docPath, 'note.md'), 'utf8');
    expect(fileContent).toBe(proven ? 'new text' : 'original text');
  });

  it('records observability when resuming a decomposed checkpoint', async () => {
    const repo = await createTempGitRepo();
    const contract = getContract(repo);
    const subtask: AgenticCodingTaskContract = {
      ...contract,
      task: 'Resume decomposed subtask',
      edits: [],
    };

    await saveCheckpoint({
      runId: 'resume-decomposed-run',
      step: 'decomposed',
      timestamp: new Date().toISOString(),
      options: { taskFile: 'task.json' },
      contract,
      currentSubtaskIndex: 0,
      reports: [],
      subtasks: [subtask],
    });

    const resume = 'resume-decomposed-run';
    const before = await loadCheckpoint(resume);
    expect((await runAgenticCodingCell({ resume })).status).toBe('blocked');
    expect(await loadCheckpoint(resume)).toEqual(before);
    const report = await runAgenticCodingCell({ resume, applyEdits: true });

    // Permission to advance the checkpoint does not turn an empty subtask into a verified one.
    expect(report.status).toBe('ready');
    expect(report.validationErrors).toEqual([]);
    expect(report.observability).toEqual(expect.objectContaining({
      eventsPath: expect.stringContaining('events.jsonl'),
      runId: expect.stringMatching(/^run_/),
      runsDir: path.join(tempRoot, 'runs'),
    }));

    let events: Array<{ data: { stepId?: string }; type: string }> = [];
    await vi.waitFor(async () => {
      events = (await fs.readFile(report.observability!.eventsPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { data: { stepId?: string }; type: string });
      expect(events.some((event) => event.type === 'run_end')).toBe(true);
    }, {
      timeout: 5_000,
      interval: 5,
    });

    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        data: expect.objectContaining({ stepId: 'resume-decomposed-checkpoint' }),
        type: 'step_start',
      }),
      expect.objectContaining({
        data: expect.objectContaining({ stepId: 'resume-decomposed-checkpoint' }),
        type: 'step_end',
      }),
      expect.objectContaining({ type: 'run_end' }),
    ]));
  });
});
