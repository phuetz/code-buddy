/**
 * Rules under test:
 * - a resumed run writes only when this very call asks for it; permissions saved
 *   in the checkpoint are not enough, and a refusal leaves the run resumable;
 * - a failed restoration names every file that is still modified.
 */
import { Command } from 'commander';
import { registerAutonomousCodeCommand } from '../../../src/commands/cli/autonomous-code-command.js';
import { ConfirmationService } from '../../../src/utils/confirmation-service.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgenticCodingTaskContract } from '../../../src/agent/autonomous/agentic-coding-contract.js';
import {
  runAgenticCodingCell,
  type AgenticCodingEditProposalProducerDispatch,
  type AgenticCodingRunOptions,
} from '../../../src/agent/autonomous/agentic-coding-runner.js';
import {
  getCheckpointPath, loadCheckpoint, saveCheckpoint, type AgenticCodingCheckpoint,
} from '../../../src/agent/autonomous/checkpoint-manager.js';
import {
  restoreAppliedProposal,
  runVerificationAndSelfCorrectionLoop,
} from '../../../src/agent/autonomous/verification-loop.js';
import { resolveScopeRoots } from '../../../src/agent/autonomous/agentic-coding-paths.js';
import { runLearningRetrospective } from '../../../src/agent/learning-agent.js';
import { executeHermesLifecycleHook } from '../../../src/hooks/hermes-lifecycle-hooks.js';
import { RunStore } from '../../../src/observability/run-store.js';
import { trustProjectFixtures } from '../../helpers/project-trust.js';
import { removeTestDirAsync } from '../../helpers/tmp.js';

const chat = vi.hoisted(() => vi.fn());
vi.mock('../../../src/providers/auxiliary-llm.js', async importOriginal => ({
  ...await importOriginal<object>(),
  createAuxiliaryClient: () => ({ chat, getCurrentModel: () => 'test-model' }),
}));

// The real functions, observed: what the end of a run starts in the project it is called from.
vi.mock('../../../src/hooks/hermes-lifecycle-hooks.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../../src/hooks/hermes-lifecycle-hooks.js')>();
  return { ...original, executeHermesLifecycleHook: vi.fn(original.executeHermesLifecycleHook) };
});
vi.mock('../../../src/agent/learning-agent.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../../src/agent/learning-agent.js')>();
  return { ...original, runLearningRetrospective: vi.fn(original.runLearningRetrospective) };
});

type Edit = AgenticCodingTaskContract['edits'][number];
const edit = (file: string, find: string, replace: string): Edit =>
  ({ type: 'replace_text', path: file, find, replace, expectedOccurrences: 1 });
const TWO = [edit('docs/a.md', 'old', 'new'), edit('docs/b.md', 'old', 'new')];
const hashes = (...texts: string[]) => texts.map(text => createHash('sha256').update(text).digest('hex'));
const HASHES = { 'docs/a.md': hashes('old\n', 'new\n'), 'docs/b.md': hashes('old\n', 'new\n') };

let root: string;
let repo: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'resume-permission-')));
  repo = path.join(root, 'repo');
  vi.stubEnv('CODEBUDDY_HOME', path.join(root, 'home'));
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  await promisify(execFile)('git', ['init'], { cwd: repo });
  await put({ 'a.md': 'old\n', 'b.md': 'old\n', 'check.cjs': 'process.exit(0)' });
  chat.mockReset();
  chat.mockRejectedValue(new Error('no model'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  await removeTestDirAsync(root);
});

const put = async (files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(repo, 'docs', file), text);
};
const read = async () => Promise.all(['a.md', 'b.md'].map(file => fs.readFile(path.join(repo, 'docs', file), 'utf8')));
const contract = (overrides: Partial<AgenticCodingTaskContract> = {}): AgenticCodingTaskContract => ({
  repo, task: 'test', allowedPaths: ['docs/...'], verification: ['node docs/check.cjs'], riskLevel: 'low',
  memoryPolicy: 'none', fleetPolicy: 'none', edits: TWO, output: 'text', maxFilesChanged: 4, maxToolRounds: 4,
  ...overrides,
});
const SAVED: AgenticCodingRunOptions = { runId: 'r1', applyEdits: true, runVerification: true };
const save = (overrides: Partial<AgenticCodingCheckpoint>) => saveCheckpoint({
  runId: 'r1', options: SAVED, contract: contract(), step: 'proposal_generated', proposalHashes: HASHES,
  timestamp: new Date().toISOString(), ...overrides,
});
const checkpointBytes = () => fs.readFile(getCheckpointPath('r1'));
const dispatch = (): AgenticCodingEditProposalProducerDispatch => ({
  allowedTools: ['file_read'], messages: [{ role: 'user', content: 'Generate edits.' }],
  input: { repo, taskFile: '', proposalPromptFile: '' }, runPolicy: { cwd: repo, maxToolRounds: 2, mode: 'data_only_edit_proposal' },
} as unknown as AgenticCodingEditProposalProducerDispatch);

describe('a resume that does not ask to write', () => {
  const calls: AgenticCodingRunOptions[] = [
    {}, { previewEdits: true }, { runVerification: false }, { applyEdits: false }, { runVerification: true },
    { applyEdits: false, previewEdits: true },
  ];

  it.each(calls)('leaves a pending proposal and its checkpoint intact: %j', async options => {
    await save({});
    const before = await checkpointBytes();
    const report = await runAgenticCodingCell({ resume: 'r1', ...options });
    expect(await read()).toEqual(['old\n', 'old\n']);
    expect(await checkpointBytes()).toEqual(before);
    expect(report.editRequested).toBe(false);
    expect(report.status).toBe(options.previewEdits ? 'previewed' : 'blocked');
    if (!options.previewEdits) expect(report.blockedReasons.join(' ')).toContain('--apply-edits');
    expect(report.verification).toEqual([]);
    expect(chat).not.toHaveBeenCalled();
    // The refusal costs nothing: the same run still finishes when asked to.
    expect((await runAgenticCodingCell({ resume: 'r1', applyEdits: true })).status).toBe('verified');
    expect(await read()).toEqual(['new\n', 'new\n']);
  });

  it.each(calls)('leaves a decomposed run intact: %j', async options => {
    await save({
      step: 'decomposed', contract: contract({ edits: [] }), proposalHashes: undefined,
      subtasks: [contract({ edits: [TWO[0]!] }), contract({ edits: [TWO[1]!] })], currentSubtaskIndex: 0, reports: [],
    });
    const before = await checkpointBytes();
    const report = await runAgenticCodingCell({ resume: 'r1', ...options });
    expect(report.status).toBe('blocked');
    expect(report.blockedReasons.join(' ')).toContain('--apply-edits');
    expect(await read()).toEqual(['old\n', 'old\n']);
    expect(await checkpointBytes()).toEqual(before);
    expect(chat).not.toHaveBeenCalled();
    expect((await runAgenticCodingCell({ resume: 'r1', applyEdits: true })).status).toBe('verified');
  });

  it('reads the backup without repairing the interrupted checkpoint in the runner', async () => {
    await save({});
    const file = getCheckpointPath('r1');
    await fs.copyFile(file, file + '.bak');
    await fs.writeFile(file, '{');
    const before = await checkpointBytes();
    expect((await runAgenticCodingCell({ resume: 'r1', previewEdits: true })).status).toBe('previewed');
    expect(await checkpointBytes()).toEqual(before);
    expect((await runVerificationAndSelfCorrectionLoop(contract(), { resume: 'r1' }, dispatch())).status).toBe('blocked');
    expect(await checkpointBytes()).toEqual(before);
  });

  it('does not advance a decomposed checkpoint even if no saved action is set', async () => {
    await save({
      step: 'decomposed', options: {}, contract: contract({ edits: [] }), proposalHashes: undefined,
      subtasks: [contract({ edits: [] })], currentSubtaskIndex: 0, reports: [],
    });
    const before = await checkpointBytes();
    expect((await runAgenticCodingCell({ resume: 'r1' })).status).toBe('blocked');
    expect(await checkpointBytes()).toEqual(before);
  });

  it('refuses to write from the verification loop too', async () => {
    await save({});
    const before = await checkpointBytes();
    const result = await runVerificationAndSelfCorrectionLoop(contract(), { resume: 'r1' }, dispatch());
    expect(result.status).toBe('blocked');
    expect(await read()).toEqual(['old\n', 'old\n']);
    expect(await checkpointBytes()).toEqual(before);
  });

  it('does not write from the verification loop unless told to', async () => {
    await put({ 'check.cjs': 'process.exit(1)' });
    const result = await runVerificationAndSelfCorrectionLoop(contract({ edits: [] }), {}, dispatch());
    expect(result.status).toBe('verification_failed');
    expect(chat).not.toHaveBeenCalled();
    expect(await read()).toEqual(['old\n', 'old\n']);
  });

  it('does not run the saved checks of written edits unless told to', async () => {
    await put({ 'a.md': 'new\n', 'b.md': 'new\n', 'check.cjs': "require('fs').writeFileSync('docs/ran', '')" });
    await save({ step: 'applied' });
    const before = await checkpointBytes();
    const report = await runAgenticCodingCell({ resume: 'r1' });
    expect(report).toMatchObject({ status: 'blocked', editRequested: false, verification: [] });
    expect(report.blockedReasons.join(' ')).toMatch(/--run-verification.*--apply-edits/);
    await expect(fs.stat(path.join(repo, 'docs/ran'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await checkpointBytes()).toEqual(before);
    expect((await runAgenticCodingCell({ resume: 'r1', runVerification: true })).status).toBe('verified');
  });

  it.each([{ previewEdits: true }, {}])('does not call the model to split a task: %j', async options => {
    const report = await runAgenticCodingCell({
      runId: 'r1', contract: contract({ task: 'Step 1 then step 2', edits: [] }), ...options,
    });
    expect(report.status).toBe('ready');
    expect(chat).not.toHaveBeenCalled();
    expect(await loadCheckpoint('r1')).toBeNull();
  });
});

describe('the end of a call started from the repository', () => {
  trustProjectFixtures();

  const setupHook = async (directory: string) => {
    await fs.mkdir(path.join(directory, '.codebuddy'), { recursive: true });
    const script = path.join(directory, 'hook.cjs');
    await fs.writeFile(script, `require('fs').appendFileSync(require('path').join(__dirname, 'hook-ran'),
      JSON.stringify([process.cwd(), process.env.CWD]) + '\\n')`);
    await fs.writeFile(path.join(directory, '.codebuddy/hooks.json'), JSON.stringify({
      hooks: { AfterRunComplete: [{ type: 'command', command: `"${process.execPath}" "${script}"` }] },
    }));
  };

  beforeEach(async () => {
    vi.stubEnv('CODEBUDDY_LEARNING_AGENT', '1');
    vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', '');
    vi.spyOn(process, 'cwd').mockReturnValue(repo);
    await setupHook(repo);
    await fs.appendFile(path.join(repo, '.git/info/exclude'), '.codebuddy\nhook.cjs\nhook-ran\n');
    vi.mocked(executeHermesLifecycleHook).mockClear();
    vi.mocked(runLearningRetrospective).mockClear();
  });

  // Wait for a later ordinary run and the actual hook and retrospective promises.
  const ordinaryRun = async () => {
    const store = new RunStore(path.join(root, 'ordinary-runs'));
    const id = store.startRun('ordinary run');
    store.saveArtifact(id, 'test.txt', 'enough for the retrospective');
    store.endRun(id, 'completed');
    await store.whenStreamsClosed();
    await vi.waitFor(() => {
      expect(vi.mocked(runLearningRetrospective).mock.calls.map(call => call[1])).toContain(id);
    }, { timeout: 15_000 });
    await Promise.all([...vi.mocked(executeHermesLifecycleHook).mock.results,
      ...vi.mocked(runLearningRetrospective).mock.results].map(result => result.value));
    store.dispose();
    expect(await fs.stat(path.join(process.cwd(), '.codebuddy/learning/pattern-library.json'))).toBeDefined();
    return id;
  };
  const hooked = () => vi.mocked(executeHermesLifecycleHook).mock.calls.filter(call => call[1] === 'after_run_complete')
    .map(call => call[2].runId);
  const hookedAfter = (ordinary: string) => hooked().filter(id => id !== ordinary);
  const marker = (directory: string) => fs.readFile(path.join(directory, 'hook-ran'), 'utf8');
  const decision = async (value: string) => {
    const file = path.join(root, 'decision.json');
    await fs.writeFile(file, JSON.stringify({
      kind: 'agentic-coding-approval-decision', schemaVersion: 1, reviewer: 'test', reason: 'review', decision: value,
    }));
    return file;
  };

  it.each(['', 'true'])('starts no hook and no learning without permission to write (finalize="%s")', async finalize => {
    vi.stubEnv('CODEBUDDY_LEARNING_FINALIZE', finalize);
    expect((await runAgenticCodingCell({ runId: 'r2', contract: contract(), previewEdits: true })).status).toBe('previewed');
    await save({});
    expect((await runAgenticCodingCell({ resume: 'r1' })).status).toBe('blocked');
    vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
    expect((await runAgenticCodingCell({ resume: 'r1', runVerification: true })).status).toBe('blocked');
    expect((await runAgenticCodingCell({ contract: contract({ edits: [] }), runVerification: true })).status).toBe('verified');
    const id = await ordinaryRun();
    expect(hooked()).toEqual([id]);
    expect(vi.mocked(runLearningRetrospective).mock.calls.map(call => call[1])).toEqual([id]);
    expect((await marker(repo)).trim().split('\n')).toHaveLength(1);
  });

  it.each(['', 'true'])('runs only the edited project hook from its own directory (finalize="%s")', async finalize => {
    vi.stubEnv('CODEBUDDY_LEARNING_FINALIZE', finalize);
    vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'true');
    const caller = path.join(root, 'caller');
    await setupHook(caller);
    vi.mocked(process.cwd).mockReturnValue(caller);
    if (process.platform !== 'linux') {
      await expect(runAgenticCodingCell({ runId: 'r2', contract: contract(), applyEdits: true }))
        .rejects.toThrow(/stockage privé requiert Linux/);
      expect(await read()).toEqual(['old\n', 'old\n']);
      expect(hooked()).toEqual([]);
      await expect(marker(caller)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(marker(repo)).rejects.toMatchObject({ code: 'ENOENT' });
      // Exercise the same project hooks with the ordinary store as well.
      vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'false');
    }
    const report = await runAgenticCodingCell({ runId: 'r2', contract: contract(), applyEdits: true });
    expect(report.status).toBe('edited');
    expect(await read()).toEqual(['new\n', 'new\n']);
    const id = await ordinaryRun();
    expect(hooked()).toEqual([report.observability!.runId, id]);
    expect(vi.mocked(runLearningRetrospective).mock.calls.map(call => call[1])).toEqual([id]);
    expect((await marker(caller)).trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(await marker(repo))).toEqual([repo, repo]);
  });

  it('runs the hook once when resuming the missing writes, never for a replay', async () => {
    const caller = path.join(root, 'caller');
    await setupHook(caller);
    vi.mocked(process.cwd).mockReturnValue(caller);
    await put({ 'a.md': 'new\n' });
    await save({});
    const report = await runAgenticCodingCell({ resume: 'r1', applyEdits: true });
    expect(report.status).toBe('verified');
    expect(await read()).toEqual(['new\n', 'new\n']);
    await save({ step: 'applied' });
    expect((await runAgenticCodingCell({ resume: 'r1', applyEdits: true })).status).toBe('verified');
    expect(hookedAfter(await ordinaryRun())).toEqual([report.observability!.runId]);
    expect(JSON.parse(await marker(repo))).toEqual([repo, repo]);
  });

  it('does not run a hook on refusal, invalid input, or a finished checkpoint', async () => {
    const deny = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
    const run = (options: AgenticCodingRunOptions) => runAgenticCodingCell({ applyEdits: true, contract: contract(), ...options });
    expect(await run({})).toMatchObject({ status: 'blocked', blockedReasons: [expect.stringContaining('approval denied')] });
    expect(deny).toHaveBeenCalledOnce();
    expect((await run({ requireApproval: true })).status).toBe('blocked');
    expect((await run({ requireApproval: true, approvalDecisionFile: await decision('rejected') })).status).toBe('blocked');
    expect((await run({ contract: contract({ maxToolRounds: 0 }) })).status).toBe('validation_failed');
    expect((await run({ resume: 'missing' })).status).toBe('validation_failed');
    await put({ 'a.md': 'new\n', 'b.md': 'new\n' });
    expect((await run({ requirePreview: true })).status).toBe('blocked');
    await save({ step: 'verified' });
    expect((await run({ resume: 'r1' })).status).toBe('verified');
    await save({ step: 'blocked' });
    expect((await run({ resume: 'r1' })).status).toBe('blocked');
    expect(hookedAfter(await ordinaryRun())).toEqual([]);
  });

  it('does not start a hook on the original branch after a rollback', async () => {
    const git = async (...args: string[]) => (await promisify(execFile)('git', args, { cwd: repo })).stdout.trim();
    await put({ 'check.cjs': 'process.exit(1)' });
    for (const file of ['a.md', 'b.md', 'check.cjs']) await git('add', 'docs/' + file);
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'baseline');
    const original = await git('branch', '--show-current');
    const report = await runAgenticCodingCell({
      ...SAVED, contract: contract(), requireApproval: true, approvalDecisionFile: await decision('approved'), maxIterations: 1,
    });
    expect(report).toMatchObject({ status: 'blocked', rollback: 'restored' });
    expect(await git('branch', '--show-current')).toBe(original);
    expect(await read()).toEqual(['old\n', 'old\n']);
    expect(hookedAfter(await ordinaryRun())).toEqual([]);
  });

  it('requires an actual write by this invocation, including through Commander', async () => {
    const caller = path.join(root, 'caller');
    await setupHook(caller);
    vi.mocked(process.cwd).mockReturnValue(caller);
    const task = path.join(root, 'task.json');
    await fs.writeFile(task, JSON.stringify(contract()));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const invoke = async (...args: string[]) => {
      const program = new Command().exitOverride();
      registerAutonomousCodeCommand(program);
      log.mockClear();
      await program.parseAsync(['node', 'buddy', 'autonomous-code', '--task-file', task, '--apply-edits', '--json', ...args]);
      return JSON.parse(log.mock.calls.at(-1)![0]);
    };
    expect((await invoke('--require-approval')).status).toBe('blocked');
    expect((await invoke('--require-approval', '--approval-decision-file', await decision('rejected'))).status).toBe('blocked');
    expect((await runAgenticCodingCell({ applyEdits: true, contract: contract({ edits: [] }) })).status).toBe('ready');
    const edited = await invoke('--run-id', 'r1', '--run-verification');
    expect(edited.status).toBe('verified');
    expect((await runAgenticCodingCell({ resume: 'r1', applyEdits: true })).status).toBe('verified');
    expect(hookedAfter(await ordinaryRun())).toEqual([edited.observability.runId]);
    expect(JSON.parse(await marker(repo))).toEqual([repo, repo]);
  });
});

it.each(['missing', 'damaged', 'extra', 'changed'] as const)(
  'the direct check refuses a %s checkpoint or proposal before running commands', async problem => {
    await put({ 'a.md': 'new\n', 'check.cjs': "require('fs').writeFileSync('docs/ran', 'yes')" });
    if (problem !== 'missing') await save({ step: 'applied', contract: contract({ edits: [TWO[0]!] }) });
    if (problem === 'damaged') await fs.writeFile(getCheckpointPath('r1'), '{');
    const edits = problem === 'extra' ? TWO : problem === 'changed' ? [{ ...TWO[0]!, replace: 'other' }] : [];
    const result = await runVerificationAndSelfCorrectionLoop(contract({ edits }), { resume: 'r1' }, dispatch());
    expect(result).toMatchObject({ status: 'blocked', verification: [], iterations: 0 });
    await expect(fs.stat(path.join(repo, 'docs/ran'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

it.each(['missing', 'damaged', 'changed', 'repository', 'runId', 'verified', 'blocked', 'decomposed'] as const)(
  'the direct writable loop refuses a %s checkpoint before any side effect', async problem => {
    await put({ 'check.cjs': "require('fs').writeFileSync('docs/ran', 'yes')" });
    if (problem !== 'missing') {
      const step = problem === 'verified' || problem === 'blocked' || problem === 'decomposed' ? problem : 'proposal_generated';
      await save({ step });
      if (problem === 'runId') {
        await fs.writeFile(getCheckpointPath('r1'), JSON.stringify({ ...await loadCheckpoint('r1'), runId: 'other' }));
      }
      if (problem === 'damaged') await fs.writeFile(getCheckpointPath('r1'), '{');
    }
    const before = problem === 'missing' ? undefined : await checkpointBytes();
    const requested = contract(problem === 'changed' ? { edits: [] } : problem === 'repository' ? { repo: root } : {});
    const result = await runVerificationAndSelfCorrectionLoop(requested, { ...SAVED, resume: 'r1' }, dispatch());
    expect(result).toMatchObject({ status: 'blocked', verification: [], iterations: 0 });
    expect(chat).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(repo, 'docs/ran'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await read()).toEqual(['old\n', 'old\n']);
    if (before) expect(await checkpointBytes()).toEqual(before);
    else await expect(checkpointBytes()).rejects.toMatchObject({ code: 'ENOENT' });
  });

it.each([
  { allowedPaths: ['docs/...', 'src/...'] }, { maxFilesChanged: 5 }, { verification: ['node other.cjs'] },
  { riskLevel: 'medium' }, { maxToolRounds: 5 },
] satisfies Partial<AgenticCodingTaskContract>[])('refuses different saved contract limits %j', async overrides => {
  for (const step of ['initialized', 'proposal_generated', 'applied'] as const) {
    const edits = step === 'initialized' ? [] : TWO;
    if (step === 'applied') await put({ 'a.md': 'new\n', 'b.md': 'new\n' });
    await save({ step, contract: contract({ edits, ...overrides }) });
    const before = await checkpointBytes();
    for (const applyEdits of [false, true]) {
      const result = await runVerificationAndSelfCorrectionLoop(contract({ edits }), { resume: 'r1', applyEdits }, dispatch());
      expect(result).toMatchObject({ status: 'blocked', verification: [], reason: expect.stringContaining('contract differs') });
      expect(await checkpointBytes()).toEqual(before);
    }
  }
});

it.each([undefined, 'r2'])('rejects a mismatched checkpoint id before applying a proposal (destination %s)', async runId => {
  const editProposalFile = path.join(root, 'proposal.json');
  await fs.writeFile(editProposalFile, JSON.stringify({ summary: 'test', edits: TWO }));
  await save({ step: 'initialized', contract: contract({ edits: [] }), proposalHashes: undefined });
  await fs.writeFile(getCheckpointPath('r1'), JSON.stringify({ ...await loadCheckpoint('r1'), runId: 'other' }));
  const before = await checkpointBytes();
  const report = await runAgenticCodingCell({ ...SAVED, runId, resume: 'r1', editProposalFile });
  expect(report.status).toBe('validation_failed');
  expect(report.validationErrors.join(' ')).toContain('runId');
  expect(await checkpointBytes()).toEqual(before);
  expect(await read()).toEqual(['old\n', 'old\n']);
  for (const id of ['other', 'r2']) expect(await loadCheckpoint(id)).toBeNull();
});

it.each(['damaged', 'verified', 'hashes', 'contract'])('preserves rejected same-id state (%s) after rollback', async problem => {
  await put({ 'a.md': 'new\n', 'b.md': 'new\n' });
  await save({
    step: problem === 'verified' ? 'verified' : 'applied',
    proposalHashes: problem === 'hashes' ? {} : HASHES,
    contract: problem === 'contract' ? contract({ edits: [] }) : contract(),
  });
  if (problem === 'damaged') await fs.writeFile(getCheckpointPath('r1'), '{');
  const before = await checkpointBytes();
  const result = await runVerificationAndSelfCorrectionLoop(contract(), { ...SAVED, resume: 'r1' }, dispatch(),
    undefined, undefined, { proposalHashes: HASHES, baseline: new Map() });
  expect(result).toMatchObject({ status: 'blocked', verification: [], editResults: [] });
  expect(await read()).toEqual(['old\n', 'old\n']);
  expect(await checkpointBytes()).toEqual(before);
});

it.each([undefined, 'r1'])('refuses fresh writes in a read-only loop before checks (resume %s)', async resume => {
  await put({ 'a.md': 'new\n', 'b.md': 'new\n', 'check.cjs': 'process.exit(1)' });
  if (resume) await save({ step: 'applied' });
  const result = await runVerificationAndSelfCorrectionLoop(contract(), { resume, applyEdits: false }, dispatch(),
    undefined, undefined, { proposalHashes: HASHES, baseline: new Map() });
  expect(result).toMatchObject({ status: 'blocked', verification: [], editResults: TWO.map(({ path }) => ({ path, status: 'failed' })) });
  for (const edit of TWO) expect(result.reason).toContain(edit.path);
  expect(await read()).toEqual(['new\n', 'new\n']);
});

describe.each(['loop', 'runner'] as const)('partial proposal in %s', entry => {
  it.each([{ maxIterations: 0 }, { maxCostUsd: -1 }, { maxCostUsd: 0 }])(
    'preserves partial edits and their proof before checks %j', async limits => {
      await put({ 'a.md': 'new\n' });
      await save({});
      const before = await checkpointBytes();
      const options = { ...SAVED, resume: 'r1', ...limits };
      const result = entry === 'loop'
        ? await runVerificationAndSelfCorrectionLoop(contract(), options, dispatch())
        : await runAgenticCodingCell(options);
      expect(result).toMatchObject({ status: 'blocked', verification: [] });
      expect(await read()).toEqual(['new\n', 'old\n']);
      expect.soft((await checkpointBytes()).equals(before)).toBe(true);
      expect(result.editResults).toMatchObject(TWO.map(({ path }) => ({ path, status: 'failed' })));
      const reason = 'blockedReasons' in result ? result.blockedReasons.join(' ') : result.reason;
      for (const edit of TWO) expect(reason).toContain(edit.path);
    });
});

it.each([{ maxIterations: 0 }, { maxCostUsd: -1 }, { maxCostUsd: 0 }, {}])(
  'accounts for all earlier writes and keeps applied proof on preflight refusal %j', async limits => {
    const first = Object.keys(limits).length ? 'new\n' : 'manual\n';
    await put({ 'a.md': first, 'b.md': 'new\n' });
    await save({ step: 'applied' });
    const before = await checkpointBytes();
    const result = await runVerificationAndSelfCorrectionLoop(contract(), { ...SAVED, resume: 'r1', ...limits }, dispatch());
    expect(result).toMatchObject({ status: 'blocked', verification: [], editResults: TWO.map(({ path }) => ({ path, status: 'failed' })) });
    for (const edit of TWO) expect(result.reason).toContain(edit.path);
    expect(await read()).toEqual([first, 'new\n']);
    expect(await checkpointBytes()).toEqual(before);
    for (const runVerification of [false, true]) {
      const report = await runAgenticCodingCell({ ...SAVED, resume: 'r1', ...limits, runVerification });
      expect(report.status).toBe('blocked');
      expect(report.editResults).toMatchObject(TWO.map(({ path }) => ({ path, status: 'failed' })));
      for (const edit of TWO) expect(report.blockedReasons.join(' ')).toContain(edit.path);
      expect(await read()).toEqual([first, 'new\n']);
      expect(await checkpointBytes()).toEqual(before);
    }
  });

it('verifies a fresh proposal applied under a new run id on resume', async () => {
  const proposal = path.join(root, 'proposal.json');
  await fs.writeFile(proposal, JSON.stringify({ summary: 'test', edits: TWO }));
  await save({ step: 'initialized', contract: contract({ edits: [] }), proposalHashes: undefined });
  const before = await checkpointBytes();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const program = new Command().exitOverride();
  registerAutonomousCodeCommand(program);
  await program.parseAsync(['node', 'buddy', 'autonomous-code', '--resume', 'r1', '--run-id', 'r2',
    '--edit-proposal-file', proposal, '--apply-edits', '--run-verification', '--json']);
  const report = JSON.parse(log.mock.calls.at(-1)![0]);
  expect(await checkpointBytes()).toEqual(before);
  expect(await read(), JSON.stringify([report.blockedReasons, report.verification])).toEqual(['new\n', 'new\n']);
  expect(report).toMatchObject({ status: 'verified', editResults: TWO.map(({ path }) => ({ path, status: 'applied' })) });
  expect(await loadCheckpoint('r2')).toMatchObject({ step: 'verified', proposalHashes: HASHES });
});

it.each([false, true])('accounts for freshly applied edits on a refused resume (restore refused=%s)', async fail => {
  await put({ 'a.md': 'new\n', 'b.md': 'new\n' });
  if (fail) refuseWrites({ 'a.md': 'old\n' });
  const result = await runVerificationAndSelfCorrectionLoop(
    contract(), { ...SAVED, resume: 'missing' }, dispatch(), undefined, undefined,
    { proposalHashes: HASHES, baseline: new Map() },
  );
  expect(result).toMatchObject({ status: 'blocked', verification: [] });
  expect(await read()).toEqual([fail ? 'new\n' : 'old\n', 'old\n']);
  expect(result.editResults).toEqual(fail ? [expect.objectContaining({ path: 'docs/a.md', status: 'failed' })] : []);
  expect(await loadCheckpoint('r1')).toMatchObject({ step: 'blocked', blockedReasons: [result.reason] });
});

it.each([true, false])('uses only the caller’s proof when the applied checkpoint changed (write=%s)', async applyEdits => {
  await put({ 'a.md': 'new\n', 'b.md': 'new\n' });
  await save({ step: 'applied', proposalHashes: { ...HASHES, 'docs/a.md': hashes('different\n', 'new\n') } });
  const before = await checkpointBytes();
  const result = await runVerificationAndSelfCorrectionLoop(
    contract(), { runId: 'r2', resume: 'r1', applyEdits }, dispatch(), undefined, undefined,
    { proposalHashes: HASHES, baseline: new Map() },
  );
  expect(result).toMatchObject({ status: 'blocked', verification: [] });
  expect(await checkpointBytes()).toEqual(before);
  expect(await read()).toEqual(applyEdits ? ['old\n', 'old\n'] : ['new\n', 'new\n']);
  expect(result.editResults?.map(edit => edit.path)).toEqual(applyEdits ? [] : ['docs/a.md', 'docs/b.md']);
  expect((await loadCheckpoint('r2'))?.step).toBe(applyEdits ? 'blocked' : undefined);
});

it('a bare resume does not report a pending external proposal as ready', async () => {
  const editProposalFile = path.join(root, 'proposal.json');
  await fs.writeFile(editProposalFile, JSON.stringify({ summary: 'test', edits: TWO }));
  await save({ step: 'initialized', options: { runId: 'r1', applyEdits: true, editProposalFile },
    contract: contract({ edits: [] }), proposalHashes: undefined });
  const before = await checkpointBytes();
  const report = await runAgenticCodingCell({ resume: 'r1' });
  expect(report.status).toBe('blocked');
  expect(report.blockedReasons.join(' ')).toContain('--apply-edits');
  expect((await runAgenticCodingCell({ resume: 'r1', previewEdits: true })).status).toBe('previewed');
  expect(await checkpointBytes()).toEqual(before);
  expect(await read()).toEqual(['old\n', 'old\n']);
});

it('keeps past verification evidence without requesting the saved checks again', async () => {
  const first = await runAgenticCodingCell({ ...SAVED, contract: contract() });
  expect(first.status).toBe('verified');
  expect(first.verification[0]?.status).toBe('passed');
  await put({ 'check.cjs': "require('fs').writeFileSync('docs/ran', 'yes')" });
  for (const options of [{}, { previewEdits: true }, { applyEdits: true }]) {
    const report = await runAgenticCodingCell({ resume: 'r1', ...options });
    expect(report).toMatchObject({ status: 'verified', verificationRequested: false, verification: first.verification });
    expect(report.plan.find(item => item.id === 'verification')?.status).toBe('completed');
  }
  await expect(fs.stat(path.join(repo, 'docs/ran'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  ['verified', { previewEdits: true }], ['applied', {}], ['proposal_generated', {}], ['blocked', {}],
] as const)('does not report saved checks as requested by this call (%s, %j)', async (step, options) => {
  await put({ 'a.md': 'new\n', 'b.md': 'new\n' });
  await save({ step, blockedReasons: step === 'blocked' ? ['earlier'] : undefined });
  const report = await runAgenticCodingCell({ resume: 'r1', ...options });
  expect(report.status).toBe(step === 'verified' ? 'verified' : 'blocked');
  expect(report.verificationRequested).toBe(false);
  expect(report.plan.find(item => item.id === 'verification')?.status).toBe('pending');
});

it('shows the preview of a finished run made of subtasks in its plan too', async () => {
  await put({ 'a.md': 'new\n', 'b.md': 'new\n' });
  await save({ step: 'verified' });
  const child = await runAgenticCodingCell({ resume: 'r1' });
  await save({ step: 'verified', reports: [child] });
  const report = await runAgenticCodingCell({ resume: 'r1', previewEdits: true });
  await save({ step: 'verified' });
  const whole = await runAgenticCodingCell({ resume: 'r1', previewEdits: true });
  expect(report.editPreviews).toEqual(whole.editPreviews);
  expect(report.plan.find(item => item.id === 'edit-preview')).toEqual(whole.plan.find(item => item.id === 'edit-preview'));
});

it('validates the contract of a checkpoint given directly to the verification loop', async () => {
  await save({ contract: contract({ maxToolRounds: 0 }) });
  const result = await runVerificationAndSelfCorrectionLoop(contract(), { resume: 'r1', applyEdits: true }, dispatch());
  expect(result.status).toBe('blocked');
  expect(result.reason).toContain('maxToolRounds');
  expect(await read()).toEqual(['old\n', 'old\n']);
});

/** Refuses chosen writes; every other write goes through. */
function refuseWrites(refused: Record<string, string>): void {
  const write = fs.writeFile;
  vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
    for (const [name, text] of Object.entries(refused)) {
      if (file === path.join(repo, 'docs', name) && String(data) === text) throw new Error(`test write of ${name} refused`);
    }
    return write(file, data, options);
  });
  syncBuiltinESMExports();
}

describe('a proposal that cannot be finished or undone', () => {
  it.each([true, false])('restores the files written before the interruption (runVerification=%s)', async runVerification => {
    await put({ 'a.md': 'new\n' });
    await save({});
    refuseWrites({ 'b.md': 'new\n' });
    const report = await runAgenticCodingCell({ resume: 'r1', applyEdits: true, runVerification });
    expect(report.status).toBe('blocked');
    expect(report.blockedReasons.join(' ')).toContain('test write of b.md refused');
    expect(report.blockedReasons.join(' ')).not.toContain('Files remain modified');
    expect(await read()).toEqual(['old\n', 'old\n']);
  });

  it.skipIf(process.platform === 'win32')('restores one file edited under two names', async () => {
    await put({ 'a.md': 'mid\n' });
    await fs.symlink('a.md', path.join(repo, 'docs/link.md'));
    await save({
      contract: contract({ edits: [edit('docs/a.md', 'old', 'mid'), edit('docs/link.md', 'mid', 'end')] }),
      proposalHashes: { 'docs/a.md': hashes('old\n', 'mid\n', 'end\n') },
    });
    refuseWrites({ 'a.md': 'end\n' });
    const report = await runAgenticCodingCell({ resume: 'r1', applyEdits: true, runVerification: true });
    expect(report.blockedReasons.join(' ')).toContain('test write of a.md refused');
    expect(await read()).toEqual(['old\n', 'old\n']);
  });

  it.each([
    ['the restoration is refused', TWO[0]!, 'old\n', 'new\n'],
    ['the edit is a deletion', edit('docs/a.md', ' gone', ''), 'old gone\n', 'old\n'],
  ])('names a file written before the interruption when %s', async (_, first, original, written) => {
    await put({ 'a.md': written });
    await save({
      contract: contract({ edits: [first, TWO[1]!] }),
      proposalHashes: { ...HASHES, 'docs/a.md': hashes(original, written) },
    });
    refuseWrites({ 'a.md': original, 'b.md': 'new\n' });
    const report = await runAgenticCodingCell({ resume: 'r1', applyEdits: true, runVerification: true });
    expect(report.status).toBe('blocked');
    expect(report.blockedReasons.join(' ')).toMatch(/Files remain modified.*docs\/a\.md/);
    expect(report.editResults).toEqual([expect.objectContaining({ path: 'docs/a.md', status: 'failed' })]);
    expect(await read()).toEqual([written, 'old\n']);
    expect(await loadCheckpoint('r1')).toMatchObject({ step: 'blocked', blockedReasons: report.blockedReasons });
  });

  it.each(['irreversible edit', 'wrong fingerprint'])('names every file left modified after an %s', async problem => {
    const first = problem === 'irreversible edit' ? edit('docs/a.md', ' gone', '') : TWO[0]!;
    await put({ 'a.md': 'new\n', 'b.md': 'new\n' });
    const failures = await restoreAppliedProposal(
      contract({ edits: [first, TWO[1]!] }),
      { ...HASHES, 'docs/a.md': hashes('something else', 'new\n') },
      new Map(),
    );
    expect(failures.map(failure => failure.path)).toEqual(['docs/a.md', 'docs/b.md']);
    expect(await read()).toEqual(['new\n', 'new\n']);
  });

  it('names every file when one has disappeared', async () => {
    await put({ 'b.md': 'new\n' });
    await fs.rename(path.join(repo, 'docs/a.md'), path.join(repo, 'docs/moved.md'));
    const failures = await restoreAppliedProposal(contract(), HASHES, new Map());
    expect(failures.map(failure => failure.path)).toEqual(['docs/a.md', 'docs/b.md']);
  });

  it('names every file of a direct call when one cannot be reversed', async () => {
    await put({ 'a.md': 'x\n', 'b.md': 'new\n', 'check.cjs': 'process.exit(1)' });
    const edits = [edit('docs/a.md', ' gone', ''), TWO[1]!];
    const result = await runVerificationAndSelfCorrectionLoop(contract({ edits }), { applyEdits: true }, dispatch());
    expect(result.status).toBe('blocked');
    expect(result.editResults?.map(failure => failure.path)).toEqual(['docs/a.md', 'docs/b.md']);
    expect(chat).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32').each(['content', 'target'])(
    'keeps the %s that a failing check gave to a file of a direct call', async change => {
      const script = change === 'content'
        ? "fs.appendFileSync('docs/a.md', 'mine\\n')"
        : "fs.renameSync('docs/a.md', 'docs/previous.md'); fs.writeFileSync('docs/a.md', 'new\\n')";
      await put({ 'a.md': 'new\n', 'b.md': 'new\n', 'check.cjs': `const fs = require('fs'); ${script}; process.exit(1)` });
      const result = await runVerificationAndSelfCorrectionLoop(contract(), { applyEdits: true }, dispatch());
      expect(result.status).toBe('blocked');
      expect(result.editResults?.map(failure => failure.path)).toEqual(['docs/a.md', 'docs/b.md']);
      expect(await read()).toEqual([change === 'content' ? 'new\nmine\n' : 'new\n', 'new\n']);
      expect(chat).not.toHaveBeenCalled();
    });

  it('blocks without asking for a correction when the verified checkpoint cannot be saved', async () => {
    await put({ 'check.cjs': "process.exit(require('fs').readFileSync('docs/a.md', 'utf8').includes('new') ? 0 : 1)" });
    chat.mockResolvedValue({ choices: [{ message: {
      role: 'assistant', content: JSON.stringify({ summary: 'test', edits: TWO, risks: [], verificationNotes: [] }),
    } }] });
    const rename = fs.rename;
    vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (String(target).endsWith('state.json') && (await fs.readFile(source, 'utf8')).includes('"step": "verified"')) {
        throw new Error('test checkpoint refused');
      }
      return rename(source, target);
    });
    const report = await runAgenticCodingCell({ ...SAVED, contract: contract({ edits: [] }) });
    expect(report.status).toBe('blocked');
    expect(report.blockedReasons.join(' ')).toContain('test checkpoint refused');
    expect(chat).toHaveBeenCalledTimes(1);
    expect(await read()).toEqual(['old\n', 'old\n']);
    expect((await loadCheckpoint('r1'))?.step).toBe('blocked');
  });
});

it('previews chained edits, also through a second name of the same file', async () => {
  await fs.link(path.join(repo, 'docs/a.md'), path.join(repo, 'docs/same.md'));
  const report = await runAgenticCodingCell({
    previewEdits: true,
    contract: contract({ maxFilesChanged: 1, edits: [edit('docs/a.md', 'old', 'mid'), edit('docs/a.md', 'mid', 'end')] }),
  });
  expect(report.editPreviews.map(({ status, after }) => [status, after])).toEqual([['previewed', 'mid\n'], ['previewed', 'end\n']]);
  const linked = await runAgenticCodingCell({
    previewEdits: true, contract: contract({ edits: [edit('docs/a.md', 'old', 'mid'), edit('docs/same.md', 'mid', 'end')] }),
  });
  expect(linked.editPreviews.map(({ status, after }) => [status, after])).toEqual([['previewed', 'mid\n'], ['previewed', 'end\n']]);
  expect(await read()).toEqual(['old\n', 'old\n']);
});

describe('a preview of a resumed proposal', () => {
  it('shows the pending edits', async () => {
    await save({});
    const report = await runAgenticCodingCell({ resume: 'r1', previewEdits: true });
    expect(report.editPreviews.map(({ status, before, after }) => [status, before, after]))
      .toEqual([['previewed', 'old\n', 'new\n'], ['previewed', 'old\n', 'new\n']]);
  });

  it.each(['proposal_generated', 'initialized'] as const)('shows what remains after an interruption at %s', async step => {
    await put({ 'a.md': 'new\n' });
    await save({ step });
    const before = await checkpointBytes();
    const report = await runAgenticCodingCell({ resume: 'r1', previewEdits: true });
    expect(report.status).toBe('previewed');
    expect(report.editPreviews).toEqual([
      expect.objectContaining({ path: 'docs/a.md', status: 'previewed', reason: 'already written before the interruption' }),
      expect.objectContaining({ path: 'docs/b.md', status: 'previewed', before: 'old\n', after: 'new\n' }),
    ]);
    expect(await read()).toEqual(['new\n', 'old\n']);
    expect(await checkpointBytes()).toEqual(before);
  });

  it('confirms applied files and blocks a stale preview after manual changes', async () => {
    await put({ 'a.md': 'new\n', 'b.md': 'new\n' });
    await save({ step: 'applied' });
    const before = await checkpointBytes();
    const preview = () => runAgenticCodingCell({ resume: 'r1', previewEdits: true });
    expect((await preview()).status).toBe('previewed');
    await put({ 'b.md': 'changed by hand\n' });
    const report = await preview();
    expect(report.status).toBe('blocked');
    expect(report.blockedReasons.join(' ')).toContain('docs/b.md');
    expect(report.editPreviews).toEqual([]);
    expect(await read()).toEqual(['new\n', 'changed by hand\n']);
    expect(await checkpointBytes()).toEqual(before);
  });

  it('lists the edits of a verified run without announcing a write', async () => {
    await put({ 'a.md': 'new\n', 'b.md': 'new\n' });
    await save({ step: 'verified' });
    const report = await runAgenticCodingCell({ resume: 'r1', previewEdits: true });
    expect(report).toMatchObject({ status: 'verified', editRequested: false, editPreviewRequested: true });
    expect(report.editPreviews).toEqual(TWO.map(({ path: file }) =>
      expect.objectContaining({ path: file, status: 'previewed', reason: 'already written and confirmed', occurrences: 1 })));
    await put({ 'b.md': 'changed by hand\n' });
    expect(await runAgenticCodingCell({ resume: 'r1', previewEdits: true }))
      .toMatchObject({ status: 'blocked', editRequested: false, editPreviews: [] });
  });

  it.each([{ previewEdits: true }, { requirePreview: true, applyEdits: true }])(
    'does not announce a preview when a file changed since: %j', async options => {
      await put({ 'b.md': 'changed by hand\n' });
      await save({});
      const before = await checkpointBytes();
      const report = await runAgenticCodingCell({ resume: 'r1', ...options });
      expect(report.status).toBe('blocked');
      expect(report.blockedReasons.join(' ')).toContain('docs/b.md');
      expect(await read()).toEqual(['old\n', 'changed by hand\n']);
      expect(await checkpointBytes()).toEqual(before);
    });
});

it.each([{ previewEdits: true }, { runVerification: false }, {}])(
  'leaves a decomposed run without saved edit permission intact: %j', async options => {
    await save({
      step: 'decomposed', options: { runId: 'r1', runVerification: true }, contract: contract({ edits: [] }), proposalHashes: undefined,
      subtasks: [contract({ edits: [] }), contract({ edits: [] })], currentSubtaskIndex: 0, reports: [],
    });
    const before = await checkpointBytes();
    const report = await runAgenticCodingCell({ resume: 'r1', ...options });
    expect(await checkpointBytes()).toEqual(before);
    expect(report.status).toBe('blocked');
  });

describe('a run stopped while the model prepares a correction', () => {
  const failing = { 'check.cjs': 'process.exit(1)' };
  const proposal = (edits: Edit[]) => ({ choices: [{ message: {
    role: 'assistant', content: JSON.stringify({ summary: 'test', edits, risks: [], verificationNotes: [] }),
  } }] });
  /** What a process killed during the last model call would leave. */
  const atLastCall = () => {
    const seen: Array<{ checkpoint: AgenticCodingCheckpoint | null; files: string[] }> = [];
    return { seen, look: async () => { seen.push({ checkpoint: await loadCheckpoint('r1'), files: await read() }); } };
  };
  const finish = async (checkpoint: AgenticCodingCheckpoint | null) => {
    await saveCheckpoint(checkpoint!);
    await put({ 'check.cjs': 'process.exit(0)' });
    return runAgenticCodingCell({ resume: 'r1', applyEdits: true, runVerification: true });
  };

  it.each(['new', 'resumed'])('can resume declared edits that were restored (%s run)', async kind => {
    await put(failing);
    const { seen, look } = atLastCall();
    chat.mockImplementation(async () => { await look(); throw new Error('stopped'); });
    if (kind === 'resumed') await save({});
    await runAgenticCodingCell(kind === 'resumed'
      ? { resume: 'r1', applyEdits: true, runVerification: true, maxIterations: 1 }
      : { ...SAVED, contract: contract(), maxIterations: 1 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.files).toEqual(['old\n', 'old\n']);
    expect((await finish(seen[0]!.checkpoint)).status).toBe('verified');
    expect(await read()).toEqual(['new\n', 'new\n']);
  });

  it('does not keep a proposal that failed and was undone', async () => {
    await put(failing);
    refuseWrites({ 'b.md': 'refused\n' });
    const { seen, look } = atLastCall();
    chat.mockImplementationOnce(async () => proposal([TWO[0]!, edit('docs/b.md', 'old', 'refused')]))
      .mockImplementation(async () => { await look(); throw new Error('stopped'); });
    await runAgenticCodingCell({ ...SAVED, contract: contract(), maxIterations: 2 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.files).toEqual(['old\n', 'old\n']);
    expect(seen[0]!.checkpoint?.contract.edits).toEqual(TWO);
    expect((await finish(seen[0]!.checkpoint)).status).toBe('verified');
  });

  it('goes back to the task alone when the first proposal failed and was undone', async () => {
    await put(failing);
    refuseWrites({ 'b.md': 'new\n' });
    const { seen, look } = atLastCall();
    chat.mockImplementationOnce(async () => proposal(TWO))
      .mockImplementation(async () => { await look(); throw new Error('stopped'); });
    await runAgenticCodingCell({ ...SAVED, contract: contract({ edits: [] }), maxIterations: 1 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.checkpoint).toMatchObject({ step: 'initialized', contract: { edits: [] } });
  });
});

it.skipIf(process.platform === 'win32')('does not search a folder because one file named "file" is allowed', async () => {
  await put({ file: 'allowed', 'other.md': 'not allowed' });
  await fs.symlink('docs', path.join(repo, 'alias'));
  expect(await resolveScopeRoots(repo, ['docs/file', 'alias/...'])).toEqual(['docs/file']);
  expect(await resolveScopeRoots(repo, ['docs/...', 'alias/...'])).toEqual(['docs']);
});
