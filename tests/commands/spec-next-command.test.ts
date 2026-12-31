/**
 * Tests for `buddy spec next` — the autonomous-runner bridge (Commit 3).
 *
 * The 286KB runner is mocked, so these assert the *story lineage* the command owns:
 * approved → in_progress before the run, then done / blocked / stays-in_progress based
 * on the run's terminal status, plus a thrown run routing to BLOCKED (never stranded).
 */

import { vi } from 'vitest';

vi.mock('../../src/agent/autonomous/agentic-coding-runner.js', () => ({
  runAgenticCodingCell: vi.fn(),
  writeAgenticCodingRunReport: vi.fn(async (_report: unknown, file: string) => {
    (await import('node:fs')).writeFileSync(file, '{}');
    return file;
  }),
  renderAgenticCodingRunReport: vi.fn(() => '[rendered report]'),
}));

import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Command } from 'commander';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs-extra';
import { validateAgenticCodingEditProposal } from '../../src/agent/autonomous/agentic-coding-contract.js';
import { createNextCommand } from '../../src/commands/spec-next.js';
import { getSpecStore, resetSpecStores } from '../../src/spec/spec-store.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import type { SpecStoryStatus } from '../../src/spec/spec-store.js';
import * as runner from '../../src/agent/autonomous/agentic-coding-runner.js';

const mockedRun = runner.runAgenticCodingCell as unknown as ReturnType<typeof vi.fn>;

function report(status: string, extra: Record<string, unknown> = {}) {
  return { status, verification: [], blockedReasons: [], validationErrors: [], ...extra };
}

const proposalData = {
  summary: 'Update the radar label',
  edits: [{ type: 'replace_text', path: 'src/radar/label.txt', find: 'old', replace: 'new' }],
};

function createProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  program.addCommand(createNextCommand());
  return program;
}

function logText(spy: jest.SpyInstance): string {
  return (spy.mock.calls as unknown[][]).map((c) => c.join(' ')).join('\n');
}

describe('buddy spec next', () => {
  let tmpDir: string;
  let cwdSpy: jest.SpyInstance;
  let consoleSpy: jest.SpyInstance;
  let consoleErrSpy: jest.SpyInstance;
  let processExitSpy: jest.SpyInstance;
  let originalExitCode: typeof process.exitCode;

  beforeEach(async () => {
    originalExitCode = process.exitCode;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spec-next-'));
    resetSpecStores();
    mockedRun.mockReset();
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(tmpDir);
    consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    processExitSpy = jest.spyOn(process, 'exit').mockImplementation(
      (() => {}) as unknown as (code?: number | string | null) => never,
    );
  });

  afterEach(async () => {
    cwdSpy.mockRestore();
    consoleSpy.mockRestore();
    consoleErrSpy.mockRestore();
    processExitSpy.mockRestore();
    process.exitCode = originalExitCode;
    resetSpecStores();
    await fs.remove(tmpDir);
  });

  /** Seed a project with one approved, runner-ready story; returns ids. */
  function seedApproved(opts: { allowedPaths?: string[]; verification?: string[] } = {}) {
    const store = getSpecStore(tmpDir);
    const p = store.createProject('p');
    const s = store.addStory(p.id, {
      title: 'Render radars',
      narrative: 'webview layer',
      acceptanceCriteria: ['shows radars'],
      allowedPaths: opts.allowedPaths ?? ['src/radar'],
      verification: opts.verification ?? ['npm test'],
      riskLevel: 'low',
    });
    store.approveStory(p.id, s.id, 'Auteur');
    return { store, projectId: p.id, storyId: s.id };
  }

  function statusOf(projectId: string, storyId: string): SpecStoryStatus | undefined {
    return getSpecStore(tmpDir).getStory(projectId, storyId)?.status;
  }

  it('verified run drives the story to DONE with verification as evidence', async () => {
    const { projectId, storyId } = seedApproved();
    mockedRun.mockResolvedValueOnce(
      report('verified', { verification: [{ command: 'npm test', status: 'passed' }] }),
    );

    await createProgram().parseAsync(['node', 'buddy', 'next']);

    expect(mockedRun).toHaveBeenCalledTimes(1);
    expect(statusOf(projectId, storyId)).toBe('done');
    expect(getSpecStore(tmpDir).getStory(projectId, storyId)?.evidence).toContain('npm test');
    expect(getSpecStore(tmpDir).getStory(projectId, storyId)?.lineage?.runId).toMatch(/^spec-/);
  });

  it('verification_failed routes the story to BLOCKED with a reason', async () => {
    const { projectId, storyId } = seedApproved();
    mockedRun.mockResolvedValueOnce(
      report('verification_failed', {
        verification: [{ command: 'npm test', status: 'failed', reason: 'red' }],
      }),
    );

    await createProgram().parseAsync(['node', 'buddy', 'next']);

    const blocked = getSpecStore(tmpDir).getStory(projectId, storyId);
    expect(blocked?.status).toBe('blocked');
    expect(process.exitCode).toBe(1);
    expect(blocked?.blockedReason).toMatch(/npm test/);
    expect(blocked?.lineage?.runId).toMatch(/^spec-/); // lineage survives the block transition
  });

  it('runs a check of the generated plan only once the person has written it', async () => {
    const { projectId, storyId } = seedApproved({ verification: ['npm test', 'npm run lint'] });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    await createProgram().parseAsync(['node', 'buddy', 'next', '--run-verification', '--fleet', 'read-only-help']);
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockRestore();
    // One check per line, then the complete command, with the options already typed.
    const message = logText(consoleErrSpy);
    expect(message.split('\n')).toEqual(expect.arrayContaining(['  npm test', '  npm run lint']));
    expect(advised(message)).toEqual(['node', 'buddy', 'next', '--fleet', 'read-only-help',
      '--run-verification', '--verify', 'npm test', '--verify', 'npm run lint']);
    expect(mockedRun).not.toHaveBeenCalled();
    expect(statusOf(projectId, storyId)).toBe('approved');

    mockedRun.mockResolvedValueOnce(report('ready'));
    await createProgram().parseAsync(advised(message));
    expect(mockedRun).toHaveBeenCalledWith(expect.objectContaining({ operatorVerification: ['npm test', 'npm run lint'] }));
  });

  it('a scaffold-only (ready) run leaves the story IN_PROGRESS with a next step', async () => {
    const { projectId, storyId } = seedApproved();
    mockedRun.mockResolvedValueOnce(report('ready'));

    await createProgram().parseAsync(['node', 'buddy', 'next']);

    expect(statusOf(projectId, storyId)).toBe('in_progress');
    expect(logText(consoleSpy)).toMatch(/--edit-proposal-file/);
  });

  /** The arguments a shell would pass for the `buddy spec next` line of a message. */
  function advised(message: string): string[] {
    const lines = message.split('\n').filter((line) => line.includes('buddy spec next'));
    expect(lines).toHaveLength(1);
    const command = lines[0]!.slice(lines[0]!.indexOf('buddy spec next'));
    const shown = process.platform === 'win32'
      ? [...command.matchAll(/'((?:[^']|'')*)'|(\S+)/g)].map((match) => match[1]?.replace(/''/g, "'") ?? match[2]!)
      : execFileSync('/bin/sh', ['-c', `buddy() { printf '%s\\n' buddy "$@"; }; ${command}`], { encoding: 'utf8' })
        .trimEnd().split('\n');
    expect(shown.slice(0, 3)).toEqual(['buddy', 'spec', 'next']);
    return ['node', 'buddy', ...shown.slice(2)];
  }

  it('finishes a prepared story with the very command its message gives', async () => {
    const { projectId, storyId } = seedApproved({ verification: ['npm test', "npm run lint -- --rule 'a b'"] });
    mockedRun.mockResolvedValueOnce(report('ready'));
    await createProgram().parseAsync(['node', 'buddy', 'next', '--allowed-path', 'docs/my notes']);
    expect(statusOf(projectId, storyId)).toBe('in_progress');
    const firstRun = getSpecStore(tmpDir).getStory(projectId, storyId)?.lineage?.runId;
    const command = advised(logText(consoleSpy));
    expect(command).toEqual(expect.arrayContaining(['--edit-proposal-file', '--apply', '--run-verification']));

    fs.writeJsonSync(command[command.indexOf('--edit-proposal-file') + 1]!, proposalData);
    // After filling the proposal, use exactly the command shown.
    resetSpecStores();
    mockedRun.mockResolvedValueOnce(report('verified', { verification: [{ command: 'npm test', status: 'passed' }] }));
    await createProgram().parseAsync(command);
    expect(logText(consoleErrSpy)).toBe('');
    expect(mockedRun).toHaveBeenLastCalledWith(expect.objectContaining({
      applyEdits: true, runVerification: true,
      operatorVerification: ['npm test', "npm run lint -- --rule 'a b'"],
      editProposalFile: expect.stringMatching(/proposal\.json$/),
    }));
    const { taskFile } = mockedRun.mock.lastCall![0] as { taskFile: string };
    expect(JSON.parse(fs.readFileSync(taskFile, 'utf8'))).toMatchObject({
      allowedPaths: ['docs/my notes', 'src/radar'],
    });
    const done = getSpecStore(tmpDir).getStory(projectId, storyId);
    expect(done?.status).toBe('done');
    expect(done?.lineage?.runId).not.toBe(firstRun);
  });

  it('shows the approval that the run asks for, and only during the run', async () => {
    seedApproved();
    const terminal = process.stdin.isTTY;
    process.stdin.isTTY = true;
    const service = ConfirmationService.getInstance();
    const during: number[] = [];
    mockedRun.mockImplementationOnce(async () => {
      during.push(service.listenerCount('confirmation-requested'));
      return report('ready');
    });
    try {
      await createProgram().parseAsync(['node', 'buddy', 'next']);
    } finally {
      process.stdin.isTTY = terminal;
    }
    expect(during).toEqual([1]);
    expect(service.listenerCount('confirmation-requested')).toBe(0);
  });

  it('says so when the run it resumes left no report', async () => {
    const { store, projectId, storyId } = seedApproved();
    store.startStory(projectId, storyId, { runId: 'run-interrupted' });
    mockedRun.mockResolvedValueOnce(report('ready'));
    await createProgram().parseAsync(['node', 'buddy', 'next', '--story', storyId]);
    expect(logText(consoleErrSpy)).toContain('run-interrupted left no report');
    expect(mockedRun).toHaveBeenCalledOnce();
  });

  it('advises applying and checking together after a rollback', async () => {
    seedApproved();
    const proposal = path.join(os.homedir(), 'outside proposal.json');
    fs.writeJsonSync(proposal, proposalData);
    mockedRun.mockResolvedValueOnce(report('edited', { rollback: 'restored' }));
    await createProgram().parseAsync(['node', 'buddy', 'next', '--edit-proposal-file', proposal, '--apply']);
    const message = logText(consoleSpy);
    expect(message).toMatch(/rolled back/i);
    expect(message).not.toContain('edits are applied');
    const command = advised(message);
    expect(command).toEqual(expect.arrayContaining(['--run-verification', '--apply', '--edit-proposal-file', proposal]));
  });

  it('preserves project, risk and JSON output and prepares a readable external proposal', async () => {
    const { projectId } = seedApproved();
    mockedRun.mockResolvedValueOnce(report('ready'));
    await createProgram().parseAsync(['node', 'buddy', 'next', '-p', projectId, '--risk', 'high', '--output', 'json']);
    const command = advised(logText(consoleErrSpy));
    for (const [option, value] of [['--project', projectId], ['--risk', 'high'], ['--output', 'json']] as const) {
      expect(command[command.indexOf(option) + 1]).toBe(value);
    }
    const proposal = command[command.indexOf('--edit-proposal-file') + 1]!;
    expect(path.isAbsolute(proposal)).toBe(true);
    expect(path.relative(tmpDir, fs.realpathSync(proposal)).startsWith('..' + path.sep)).toBe(true);
    expect(validateAgenticCodingEditProposal(fs.readJsonSync(proposal)).success).toBe(true);
  });

  it('keeps the story resumable for an untouched example, invalid JSON or a wrong edit shape', async () => {
    const { store, storyId, projectId } = seedApproved();
    mockedRun.mockResolvedValueOnce(report('ready'));
    await createProgram().parseAsync(['node', 'buddy', 'next']);
    const command = advised(logText(consoleSpy));
    const file = command[command.indexOf('--edit-proposal-file') + 1]!;
    const original = store.getStory(projectId, storyId);
    for (const text of [fs.readFileSync(file, 'utf8'), '{', '{"summary":"update","edits":[{}]}']) {
      fs.writeFileSync(file, text);
      consoleErrSpy.mockClear();
      await createProgram().parseAsync(command);
      expect(logText(consoleErrSpy)).toMatch(/proposal.*[\s\S]*retry/i);
      expect(store.getStory(projectId, storyId)).toEqual(original);
      expect(mockedRun).toHaveBeenCalledOnce();
    }
    fs.writeJsonSync(file, proposalData);
    mockedRun.mockResolvedValueOnce(report('verified'));
    await createProgram().parseAsync(command);
    expect(statusOf(projectId, storyId)).toBe('done');
  });

  it.each(['verified', 'blocked'] as const)('identifies only this story’s saved work on resume and after %s, even after stash reordering', async status => {
    const { store, storyId, projectId } = seedApproved();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8' }).trim();
    git('init', '-q');
    fs.writeFileSync(path.join(tmpDir, '.gitignore'), '.codebuddy/\n');
    git('add', '.gitignore');
    git('commit', '-qm', 'initial');
    const save = (id: string, file: string) => {
      const name = `codebuddy-self-improve-spec-${id}-${randomUUID()}`;
      fs.writeFileSync(path.join(tmpDir, file), id);
      git('stash', 'push', '--include-untracked', '-m', name);
      return { name, oid: git('rev-parse', 'refs/stash') };
    };
    const saved = save(storyId, 'mine');
    const other = save(storyId + '-other', 'other');
    store.startStory(projectId, storyId, { runId: 'old' });
    mockedRun.mockImplementationOnce(async () => {
      expect(logText(consoleErrSpy)).toContain(saved.name);
      expect(fs.existsSync(path.join(tmpDir, 'mine'))).toBe(false);
      return report(status, { blockedReasons: status === 'blocked' ? ['restore failed'] : [] });
    });
    await createProgram().parseAsync(['node', 'buddy', 'next', '--story', storyId, '--output', 'json']);
    const output = logText(consoleErrSpy);
    const command = 'git stash apply --index ' + saved.oid;
    const [resume, final] = output.split(status === 'verified' ? '→ DONE' : '→ BLOCKED');
    for (const phase of [resume, final]) {
      expect(phase).toMatch(/your changes/i);
      expect(phase).toContain(saved.name);
      expect(phase).toContain(command);
    }
    expect(output).not.toContain(other.name);
    expect(output).not.toContain(other.oid);
    expect(JSON.parse(logText(consoleSpy)).status).toBe(status);
    expect(fs.existsSync(path.join(tmpDir, 'mine'))).toBe(false);
    const line = output.split('\n').find(text => text.trim() === command)!;
    git(...line.trim().split(' ').slice(1));
    expect(fs.readFileSync(path.join(tmpDir, 'mine'), 'utf8')).toBe(storyId);
    expect(fs.existsSync(path.join(tmpDir, 'other'))).toBe(false);
    expect(git('stash', 'list', '--format=%H').split('\n')).toEqual([other.oid, saved.oid]);
  });

  it('keeps an interrupted sandbox resumable and shows the branch and recovery advice', async () => {
    const { store, storyId, projectId } = seedApproved();
    store.startStory(projectId, storyId, { runId: 'old' });
    mockedRun.mockResolvedValueOnce(report('blocked', {
      interruptedBranch: 'tmp-self-improve-spec-old',
      blockedReasons: ['Changes still on tmp-self-improve-spec-old. Inspect git diff and git stash list.'],
    }));
    await createProgram().parseAsync(['node', 'buddy', 'next', '--story', storyId]);
    expect(mockedRun).toHaveBeenCalledWith(expect.objectContaining({ resumeStoryId: storyId }));
    expect(statusOf(projectId, storyId)).toBe('in_progress');
    expect(logText(consoleSpy)).toMatch(/still on tmp-self-improve-spec-old.*git stash list/);
    expect(logText(consoleSpy)).not.toContain('[rendered report]');
    expect(process.exitCode).toBe(1);
  });

  it('releases the reservation on process exit even if the runner has not returned', async () => {
    const { store, storyId, projectId } = seedApproved();
    const before = new Set(process.listeners('exit'));
    let released = false;
    mockedRun.mockImplementationOnce(async () => {
      const current = () => store.getStory(projectId, storyId)?.lineage?.ownerPid;
      if (current() === process.pid) {
        const handlers = process.listeners('exit').filter(listener => !before.has(listener));
        for (const listener of handlers) listener.call(process, 1);
        released = current() === undefined;
      }
      return report('ready');
    });
    await createProgram().parseAsync(['node', 'buddy', 'next']);
    expect(released).toBe(true);
    expect(process.listeners('exit')).toEqual([...before]);
  });

  it('refuses another explicit start while the owner is alive', async () => {
    const { projectId, storyId, store } = seedApproved();
    mockedRun.mockImplementationOnce(async ({ runId }) => {
      await createProgram().parseAsync(['node', 'buddy', 'next', '--story', storyId]);
      expect(store.getStory(projectId, storyId)?.lineage?.runId).toBe(runId);
      return report('ready');
    }).mockResolvedValueOnce(report('ready'));
    await createProgram().parseAsync(['node', 'buddy', 'next']);
    expect(mockedRun).toHaveBeenCalledOnce();
    expect(logText(consoleErrSpy)).toMatch(/already running/i);
    expect(statusOf(projectId, storyId)).toBe('in_progress');
  });

  it.each(['verified', 'blocked', 'ready', 'error', 'interrupted'])('rejects stale %s results under the story lock', async status => {
    const { storyId, projectId, store } = seedApproved();
    let file = '';
    mockedRun.mockImplementationOnce(async ({ taskFile }) => {
      file = path.join(path.dirname(taskFile), 'report.json');
      // Another owner was recorded outside this process while the old runner was suspended.
      const storyFile = path.join(tmpDir, '.codebuddy', 'specs', projectId, 'stories', storyId + '.md');
      const raw = fs.readFileSync(storyFile, 'utf8');
      fs.writeFileSync(storyFile, raw.replace(/"runId": "[^"]+"/, '"runId": "new-owner"'));
      if (status === 'error') throw new Error('failed');
      if (status === 'interrupted') throw new DOMException('interrupted', 'AbortError');
      return report(status);
    });
    await createProgram().parseAsync(['node', 'buddy', 'next']);
    expect(store.getStory(projectId, storyId)).toMatchObject({ status: 'in_progress', lineage: { runId: 'new-owner' } });
    expect(fs.existsSync(file)).toBe(false);
    expect(logText(consoleErrSpy)).toMatch(/superseded/i);
    expect(logText(consoleSpy)).not.toMatch(/DONE|BLOCKED|buddy spec next/);
  });

  it('reclaims a dead reservation only with an explicit story', async () => {
    const { storyId, projectId, store } = seedApproved();
    store.startStory(projectId, storyId, { runId: 'dead' });
    const file = path.join(tmpDir, '.codebuddy', 'specs', projectId, 'stories', storyId + '.md');
    const raw = fs.readFileSync(file, 'utf8');
    const pid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
    fs.writeFileSync(file, raw.replace('"runId": "dead"', '"runId": "dead", "ownerPid": ' + pid));
    await createProgram().parseAsync(['node', 'buddy', 'next']);
    expect(mockedRun).not.toHaveBeenCalled();
    mockedRun.mockResolvedValueOnce(report('ready'));
    await createProgram().parseAsync(['node', 'buddy', 'next', '--story', storyId]);
    expect(mockedRun).toHaveBeenCalledOnce();
    expect(store.getStory(projectId, storyId)?.lineage).not.toHaveProperty('ownerPid');
  });

  it('keeps every check required when a story is resumed', async () => {
    const { projectId, storyId } = seedApproved({ verification: ['npm test', 'npm run lint'] });
    mockedRun.mockResolvedValueOnce(report('ready'));
    await createProgram().parseAsync(['node', 'buddy', 'next']);
    mockedRun.mockClear();
    await createProgram().parseAsync(
      ['node', 'buddy', 'next', '--story', storyId, '--run-verification', '--verify', 'npm test']);
    expect(mockedRun).not.toHaveBeenCalled();
    expect(processExitSpy).toHaveBeenCalledWith(1);
    expect(logText(consoleErrSpy)).toContain('npm run lint');
    expect(statusOf(projectId, storyId)).toBe('in_progress');
  });

  it.each(['done', 'blocked'] as const)('never resumes a %s story, nor any story by itself', async (status) => {
    const { store, projectId, storyId } = seedApproved();
    store.startStory(projectId, storyId);
    await createProgram().parseAsync(['node', 'buddy', 'next']);
    expect(mockedRun).not.toHaveBeenCalled();
    if (status === 'done') store.completeStory(projectId, storyId, 'proof');
    else store.blockStory(projectId, storyId, 'why');
    await createProgram().parseAsync(['node', 'buddy', 'next', '--story', storyId]);
    expect(mockedRun).not.toHaveBeenCalled();
    expect(statusOf(projectId, storyId)).toBe(status);
    expect(logText(consoleErrSpy)).toContain(status);
  });

  it('a thrown run blocks the story (never stranded in_progress)', async () => {
    const { projectId, storyId } = seedApproved();
    mockedRun.mockRejectedValueOnce(new Error('provider exploded'));

    await createProgram().parseAsync(['node', 'buddy', 'next']);

    const blocked = getSpecStore(tmpDir).getStory(projectId, storyId);
    expect(blocked?.status).toBe('blocked');
    expect(blocked?.blockedReason).toMatch(/provider exploded/);
    expect(blocked?.lineage?.runId).toMatch(/^spec-/); // runId set before the run survives the block
  });

  it('refuses (without transition) when the contract cannot be built', async () => {
    const { projectId, storyId } = seedApproved({ allowedPaths: [], verification: [] });

    await createProgram().parseAsync(['node', 'buddy', 'next']);

    expect(mockedRun).not.toHaveBeenCalled();
    expect(statusOf(projectId, storyId)).toBe('approved'); // unchanged
    expect(logText(consoleErrSpy)).toMatch(/Cannot build a task contract/);
  });

  it('--dry-run prints the contract and does not transition or run', async () => {
    const { projectId, storyId } = seedApproved();

    await createProgram().parseAsync(['node', 'buddy', 'next', '--dry-run']);

    expect(mockedRun).not.toHaveBeenCalled();
    expect(statusOf(projectId, storyId)).toBe('approved');
    expect(logText(consoleSpy)).toMatch(/"repo"/);
  });

  it('outputs one JSON contract in dry run and one JSON report after execution', async () => {
    const { projectId, storyId } = seedApproved();
    const args = ['node', 'buddy', 'next', '--output', 'json'];
    await createProgram().parseAsync([...args, '--dry-run']);
    expect(JSON.parse(logText(consoleSpy))).toMatchObject({ output: 'json' });
    expect(statusOf(projectId, storyId)).toBe('approved');

    consoleSpy.mockClear();
    mockedRun.mockResolvedValueOnce(report('ready'));
    await createProgram().parseAsync(args);
    expect(JSON.parse(logText(consoleSpy))).toMatchObject({ status: 'ready' });
    expect(statusOf(projectId, storyId)).toBe('in_progress');
  });

  it('picks the oldest approved story when --story is omitted', async () => {
    const store = getSpecStore(tmpDir);
    const p = store.createProject('p');
    const first = store.addStory(p.id, { title: 'first', acceptanceCriteria: ['a'], allowedPaths: ['src'], verification: ['npm test'] });
    const second = store.addStory(p.id, { title: 'second', acceptanceCriteria: ['b'], allowedPaths: ['src'], verification: ['npm test'] });
    store.approveStory(p.id, second.id, 'r');
    store.approveStory(p.id, first.id, 'r');
    mockedRun.mockResolvedValueOnce(report('ready'));

    await createProgram().parseAsync(['node', 'buddy', 'next', '-p', p.id]);

    // first has the smaller createdAt, so it is chosen
    expect(statusOf(p.id, first.id)).toBe('in_progress');
    expect(statusOf(p.id, second.id)).toBe('approved');
  });

  it('rejects a --story that is not approved', async () => {
    const store = getSpecStore(tmpDir);
    const p = store.createProject('p');
    const s = store.addStory(p.id, { title: 'draft one', acceptanceCriteria: ['a'], allowedPaths: ['src'], verification: ['npm test'] });

    await createProgram().parseAsync(['node', 'buddy', 'next', '-p', p.id, '--story', s.id]);

    expect(mockedRun).not.toHaveBeenCalled();
    expect(logText(consoleErrSpy)).toMatch(/not approved/);
  });
});
