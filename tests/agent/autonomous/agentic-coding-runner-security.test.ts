import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'node:path';
import fs from 'node:fs/promises';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import {
  persistRunArtifact,
  renderAgenticCodingRunReport,
  runAgenticCodingCell
} from '../../../src/agent/autonomous/agentic-coding-runner.js';
import { ConfirmationService } from '../../../src/utils/confirmation-service.js';
import { auditLogger } from '../../../src/security/audit-logger.js';
import { CodeBuddyClient } from '../../../src/codebuddy/client.js';
import { loadCheckpoint, saveCheckpoint } from '../../../src/agent/autonomous/checkpoint-manager.js';

const execFileAsync = promisify(execFile);

describe('AgenticCodingRunner - Security and Self-Improvement', () => {
  let tempRoot: string;
  let tempRepo: string;
  let oldGrokKey: string | undefined;

  beforeEach(async () => {
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codebuddy-security-test-')));
    // Pin a dummy provider for self-correction and mock its chat method below.
    oldGrokKey = process.env.GROK_API_KEY;
    process.env.GROK_API_KEY = 'test-dummy-key-not-used';
    // Set up a dummy Git repository for tests
    tempRepo = path.join(tempRoot, 'test-git-repo');
    await fs.mkdir(tempRepo, { recursive: true });
    await execFileAsync('git', ['init'], { cwd: tempRepo });
    // The byte-for-byte rollback assertions use LF, independent of Git for Windows defaults.
    await execFileAsync('git', ['config', 'core.autocrlf', 'false'], { cwd: tempRepo });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: tempRepo });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: tempRepo });
    const readmeFile = path.join(tempRepo, 'README.md');
    await fs.writeFile(readmeFile, 'Initial README content\n', 'utf8');
    await execFileAsync('git', ['add', 'README.md'], { cwd: tempRepo });
    await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: tempRepo });
    
    auditLogger.clear();
    vi.spyOn(CodeBuddyClient.prototype, 'chat').mockRejectedValue(new Error('Mock LLM error'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (oldGrokKey === undefined) {
      delete process.env.GROK_API_KEY;
    } else {
      process.env.GROK_API_KEY = oldGrokKey;
    }
    await fs.rm(tempRoot, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('persistRunArtifact', () => {
    it('redacts secrets (e.g. OpenAI API key) when writing files', async () => {
      const artifactPath = path.join(tempRoot, 'report.json');
      const sensitiveContent = JSON.stringify({
        message: 'Running preflight',
        key: 'sk-1234567890abcdef1234567890abcdef'
      }, null, 2);

      await persistRunArtifact(artifactPath, sensitiveContent);

      const fileContent = await fs.readFile(artifactPath, 'utf8');
      expect(fileContent).not.toContain('sk-1234567890abcdef1234567890abcdef');
      expect(fileContent).toContain('[REDACTED:OPENAI_KEY]');
    });
  });

  describe('Self-Improvement Detection and Branch Lifecycle', () => {
    it('leaves interrupted verification changes on their original sandbox branch', async () => {
      vi.spyOn(process, 'cwd').mockReturnValue(tempRepo);
      const git = async (...args: string[]) => (await execFileAsync('git', args, { cwd: tempRepo })).stdout.trim();
      const branch = 'tmp-self-improve-spec-st-example-first';
      await git('checkout', '-b', branch);
      await fs.writeFile(path.join(tempRepo, 'README.md'), 'first run');
      const taskFile = path.join(tempRoot, 'task.json');
      await fs.writeFile(taskFile, JSON.stringify({
        repo: tempRepo, task: 'Check the README', allowedPaths: ['README.md'],
        verification: ['node --version'], riskLevel: 'low',
      }));
      const confirm = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
      const report = await runAgenticCodingCell({
        taskFile, runId: 'spec-st-example-second', resumeStoryId: 'st-example', runVerification: true,
      });
      expect(report.interruptedBranch).toBe(branch);
      expect(report.blockedReasons.join(' ')).toContain('still on branch ' + branch);
      expect(report.blockedReasons.join(' ')).toMatch(/git diff.*checks manually.*git stash push/);
      expect(confirm).not.toHaveBeenCalled();
      expect(await git('branch', '--show-current')).toBe(branch);
      expect(await git('stash', 'list')).toBe('');
      expect(await fs.readFile(path.join(tempRepo, 'README.md'), 'utf8')).toBe('first run');
    });

    // Use a POSIX wrapper around real Git to control the moment just after stash push.
    it.skipIf(process.platform === 'win32').each(['translated diagnostic', 'concurrent stash'])(
      'does not apply another run’s stash after a %s', async scenario => {
      vi.spyOn(process, 'cwd').mockReturnValue(tempRepo);
      vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
      const git = async (...args: string[]) => (await execFileAsync('git', args, { cwd: tempRepo })).stdout.trim();
      const mine = path.join(tempRepo, 'mine.txt');
      await fs.writeFile(mine, 'my changes');
      await git('stash', 'push', '--include-untracked', '-m', 'codebuddy-self-improve-spec-st-example-first');
      const saved = await git('rev-parse', 'refs/stash');
      const taskFile = path.join(tempRoot, 'task.json');
      await fs.writeFile(taskFile, JSON.stringify({
        repo: tempRepo, task: 'Check the README', allowedPaths: ['README.md'],
        verification: ['node --version'], riskLevel: 'low',
      }));
      const concurrent = scenario === 'concurrent stash';
      const afterPush = concurrent
        ? 'echo concurrent > other.txt && "$realGit" stash push --include-untracked -m codebuddy-self-improve-spec-st-other'
        : 'echo "Aucune modification à remiser"';
      await fs.writeFile(path.join(tempRoot, 'git'), `#!/bin/sh
realGit=${realGitForShell()}
case " $* " in
  *" stash push "*) "$realGit" "$@" >/dev/null && ${afterPush} ;;
  *) exec "$realGit" "$@" ;;
esac
`, { mode: 0o755 });
      vi.stubEnv('PATH', tempRoot + path.delimiter + process.env.PATH);
      try {
        const report = await runAgenticCodingCell({
          taskFile, runId: 'spec-st-example-next', resumeStoryId: 'st-example', applyEdits: true, runVerification: true,
        });
        if (concurrent) {
          expect(report.status).toBe('blocked');
          expect(report.blockedReasons.join(' ')).toContain('Stash changed during setup');
          expect(await git('stash', 'list', '-1', '--format=%s')).toContain('codebuddy-self-improve-spec-st-other');
          await expect(fs.stat(path.join(tempRepo, 'other.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
        } else {
          expect(report.status).toBe('verified');
          expect(await git('stash', 'list', '--format=%H')).toBe(saved);
        }
        await expect(fs.stat(mine)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally { vi.unstubAllEnvs(); }
    });

    it('flags self-improvement, prompts for human approval, and rolls back if approval is denied', async () => {
      // Mock process.cwd() to return our tempRepo path, so isSelfImprovement detects it
      vi.spyOn(process, 'cwd').mockReturnValue(tempRepo);

      // Create a task file targeting tempRepo
      const taskFile = path.join(tempRoot, 'task.json');
      const contract = {
        repo: tempRepo,
        task: 'Fix the README formatting',
        allowedPaths: ['README.md'],
        verification: ['node --version'],
        riskLevel: 'low',
        edits: [{
          type: 'replace_text',
          path: 'README.md',
          find: 'Initial README content',
          replace: 'Modified README content'
        }]
      };
      await fs.writeFile(taskFile, JSON.stringify(contract, null, 2), 'utf8');

      // Mock confirmation service to deny approval
      const confirmationService = ConfirmationService.getInstance();
      const spyConfirm = vi.spyOn(confirmationService, 'requestConfirmation').mockResolvedValue({
        confirmed: false,
        feedback: 'Safety sandbox policy denied self-improvement'
      });

      const report = await runAgenticCodingCell({
        taskFile,
        applyEdits: true,
        runVerification: true,
        runId: 'deny-test'
      });

      expect(spyConfirm).toHaveBeenCalled();
      expect(report.status).toBe('blocked');
      expect(report.blockedReasons).toContain('Self-improvement approval denied: Safety sandbox policy denied self-improvement');

      // Verify that audit log contains the block action
      const logs = auditLogger.getEntriesByAction('self_improvement');
      expect(logs.length).toBeGreaterThan(0);
      expect(logs[0].decision).toBe('block');
      expect(logs[0].details).toContain('Self-improvement approval denied');

      // Verify repo is untouched (no branch created or left checkout)
      const { stdout: branchOut } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: tempRepo });
      expect(branchOut.trim()).not.toContain('tmp-self-improve-deny-test');
    });

    it('rolls back edits and sandbox branch if verification loop fails or returns blocked status', async () => {
      vi.spyOn(process, 'cwd').mockReturnValue(tempRepo);

      const taskFile = path.join(tempRoot, 'task.json');
      const contract = {
        repo: tempRepo,
        task: 'Fix the README formatting',
        allowedPaths: ['README.md'],
        verification: ['node --check missing-fixture.js'], // failing verification command
        riskLevel: 'low',
        edits: [{
          type: 'replace_text',
          path: 'README.md',
          find: 'Initial README content',
          replace: 'Modified README content'
        }]
      };
      await fs.writeFile(taskFile, JSON.stringify(contract, null, 2), 'utf8');

      // Mock confirmation service to approve
      const confirmationService = ConfirmationService.getInstance();
      const spyConfirm = vi.spyOn(confirmationService, 'requestConfirmation').mockResolvedValue({
        confirmed: true
      });

      const report = await runAgenticCodingCell({
        taskFile,
        applyEdits: true,
        runVerification: true,
        runId: 'fail-test'
      });

      expect(spyConfirm).toHaveBeenCalled();
      // The verification failed, so runner rolls back
      expect(report.status).toBe('blocked');

      // Check if audit logs show the rollback
      const logs = auditLogger.getEntriesByAction('self_improvement');
      const rollbackLog = logs.find(log => log.decision === 'block' && log.details?.includes('rolled back'));
      expect(rollbackLog).toBeDefined();
      expect(report.rollback).toBe('restored');

      // Check if active branch is restored to original (main/master) and sandbox branch is deleted
      const { stdout: branchOut } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: tempRepo });
      expect(branchOut.trim()).not.toContain('tmp-self-improve-fail-test');

      // Check if sandbox branch was cleaned up
      const { stdout: branches } = await execFileAsync('git', ['branch'], { cwd: tempRepo });
      expect(branches).not.toContain('tmp-self-improve-fail-test');

      // Check if README.md was rolled back to initial state
      const readmeContent = await fs.readFile(path.join(tempRepo, 'README.md'), 'utf8');
      expect(readmeContent).toContain('Initial README content');
    });

    it('reports a failed branch rollback and retains the stash off the original branch', async () => {
      vi.spyOn(process, 'cwd').mockReturnValue(tempRepo);
      vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
      const git = async (...args: string[]) => (await execFileAsync('git', args, { cwd: tempRepo })).stdout.trim();
      const originalBranch = await git('branch', '--show-current');
      const readme = path.join(tempRepo, 'README.md');
      await fs.writeFile(readme, 'Initial README content\nPre-existing work\n');
      const taskFile = path.join(tempRoot, 'task.json');
      await fs.writeFile(taskFile, JSON.stringify({
        repo: tempRepo, task: 'Revise the README', allowedPaths: ['README.md'],
        verification: ['node --version'], riskLevel: 'low',
        edits: [{ type: 'replace_text', path: 'README.md', find: 'Initial', replace: 'Edited' }],
      }));
      const write = fs.writeFile;
      const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
        if (file === readme && data.toString().startsWith('Edited')) await git('branch', '-D', originalBranch);
        return write(file, data, options);
      });
      const report = await runAgenticCodingCell({ taskFile, applyEdits: true, runId: 'failed-checkout' });
      writeSpy.mockRestore();
      expect(report).toMatchObject({ status: 'blocked', rollback: 'failed' });
      expect(report.blockedReasons.join(' ')).toContain('Self-improvement rollback failed:');
      expect(renderAgenticCodingRunReport(report)).toContain('Rollback: failed');
      expect(await git('stash', 'list')).toContain('failed-checkout');
      expect(await fs.readFile(readme, 'utf8')).toBe('Initial README content\n');
      expect(await git('branch', '--show-current')).toBe('tmp-self-improve-failed-checkout');
      expect(await loadCheckpoint('failed-checkout')).toMatchObject({ step: 'blocked', blockedReasons: report.blockedReasons });
    });

    describe('git state around a self-improvement run', () => {
      const git = async (...args: string[]) => (await execFileAsync('git', args, { cwd: tempRepo })).stdout.trim();
      const contract = (overrides: object = {}) => ({
        repo: tempRepo, task: 'Revise the README', allowedPaths: ['README.md'], verification: ['node --version'],
        riskLevel: 'low' as const, output: 'text' as const, maxFilesChanged: 2, maxToolRounds: 2,
        memoryPolicy: 'none' as const, fleetPolicy: 'none' as const,
        edits: [{ type: 'replace_text' as const, path: 'README.md', find: 'Initial', replace: 'Edited', expectedOccurrences: 1 }],
        ...overrides,
      });
      const readme = () => fs.readFile(path.join(tempRepo, 'README.md'), 'utf8');
      /** A POSIX wrapper around real Git that refuses one subcommand. */
      const refuseGit = async (pattern: string) => {
        const bin = path.join(tempRoot, 'bin');
        await fs.mkdir(bin);
        await fs.writeFile(path.join(bin, 'git'),
          `#!/bin/sh\ncase " $* " in\n  *"${pattern}"*) echo "test git refused" >&2; exit 1 ;;\nesac\nexec ${realGitForShell()} "$@"\n`,
          { mode: 0o755 });
        vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
      };
      beforeEach(() => {
        vi.stubEnv('CODEBUDDY_HOME', path.join(tempRoot, 'home'));
        vi.spyOn(process, 'cwd').mockReturnValue(tempRepo);
        vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
      });

      it('does not leave a verified checkpoint when the previous work cannot come back', async () => {
        await fs.writeFile(path.join(tempRepo, 'README.md'), 'Initial README content\nPre-existing work\n');
        const report = await runAgenticCodingCell({ contract: contract(), applyEdits: true, runVerification: true, runId: 'lost-wip' });
        expect(report).toMatchObject({ status: 'blocked', rollback: 'failed' });
        expect(report.blockedReasons.join(' ')).toContain('Failed to restore pre-existing work');
        expect(await loadCheckpoint('lost-wip')).toMatchObject({ step: 'blocked', blockedReasons: report.blockedReasons });
        expect((await runAgenticCodingCell({ resume: 'lost-wip' })).status).toBe('blocked');
        expect(await git('stash', 'list')).toContain('lost-wip');
      });

      it('returns to a detached HEAD and gives the previous work back there', async () => {
        await git('checkout', '--detach');
        const head = await git('rev-parse', 'HEAD');
        await fs.writeFile(path.join(tempRepo, 'README.md'), 'Initial README content\nPre-existing work\n');
        const report = await runAgenticCodingCell({ contract: contract(), applyEdits: true, runId: 'detached' });
        expect(report).toMatchObject({ status: 'edited', rollback: 'restored' });
        expect(await git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
        expect(await git('rev-parse', 'HEAD')).toBe(head);
        expect(await git('branch', '--list', 'tmp-self-improve-*')).toBe('');
        expect(await git('stash', 'list')).toBe('');
        expect(await readme()).toBe('Initial README content\nPre-existing work\n');
      });

      it.skipIf(process.platform === 'win32')('reports a lost restoration after a sandbox that could not start', async () => {
        await fs.writeFile(path.join(tempRepo, 'README.md'), 'Initial README content\nPre-existing work\n');
        // A branch below this name prevents Git from creating the sandbox branch.
        await git('branch', 'tmp-self-improve-no-sandbox/taken');
        await refuseGit(' stash apply ');
        const report = await runAgenticCodingCell({ contract: contract(), applyEdits: true, runId: 'no-sandbox' });
        expect(report).toMatchObject({ status: 'blocked', rollback: 'failed' });
        expect(await loadCheckpoint('no-sandbox')).toMatchObject({ step: 'blocked', blockedReasons: report.blockedReasons });
        expect(await git('stash', 'list')).toContain('no-sandbox');
      });

      it.skipIf(process.platform === 'win32')('records a failed rollback of a run without declared edits', async () => {
        await refuseGit(' checkout -f ');
        const report = await runAgenticCodingCell({
          contract: contract({ edits: [], verification: ['node --check missing-fixture.js'] }), applyEdits: true, runVerification: true, runId: 'check-only',
        });
        expect(report).toMatchObject({ status: 'blocked', rollback: 'failed' });
        expect(await loadCheckpoint('check-only')).toMatchObject({ step: 'blocked', blockedReasons: report.blockedReasons });
      });

      it('verifies applied edits on resume without moving the working tree', async () => {
        await fs.writeFile(path.join(tempRepo, 'README.md'), 'Edited README content\n');
        const digest = (text: string) => createHash('sha256').update(text).digest('hex');
        await saveCheckpoint({
          runId: 'read-only', step: 'applied', contract: contract(), timestamp: new Date().toISOString(),
          options: { runId: 'read-only', applyEdits: true, runVerification: true },
          proposalHashes: { 'README.md': ['Initial README content\n', 'Edited README content\n'].map(digest) },
        });
        const saved = await loadCheckpoint('read-only');
        const state = async () => [await git('reflog'), await git('branch'), await git('stash', 'list'), await readme()];
        const before = await state();
        const report = await runAgenticCodingCell({ resume: 'read-only', runVerification: true });
        expect(report.status).toBe('verified');
        expect(report.rollback).toBeUndefined();
        expect(await state()).toEqual(before);
        expect(await loadCheckpoint('read-only')).toEqual(saved);
      });

      describe('resuming edits with permission to write', () => {
        const digest = (text: string) => createHash('sha256').update(text).digest('hex');
        const notes = () => fs.readFile(path.join(tempRepo, 'notes.md'), 'utf8');
        const two = () => contract({
          allowedPaths: ['README.md', 'notes.md'],
          edits: ['README.md', 'notes.md'].map(file => ({
            type: 'replace_text' as const, path: file, find: 'Initial', replace: 'Edited', expectedOccurrences: 1,
          })),
        });
        const gitState = async () => [await git('reflog'), await git('branch'), await git('stash', 'list')];
        const interrupt = async (step: 'applied' | 'proposal_generated', original = 'Initial README content\n') => {
          await fs.writeFile(path.join(tempRepo, 'notes.md'), 'Initial notes\n');
          await git('add', 'notes.md');
          await git('commit', '-m', 'notes');
          await fs.writeFile(path.join(tempRepo, 'README.md'), original.replace('Initial', 'Edited'));
          if (step === 'applied') await fs.writeFile(path.join(tempRepo, 'notes.md'), 'Edited notes\n');
          await saveCheckpoint({
            runId: 'r1', step, contract: two(), timestamp: new Date().toISOString(),
            options: { runId: 'r1', applyEdits: true, runVerification: true },
            proposalHashes: {
              'README.md': [original, original.replace('Initial', 'Edited')].map(digest),
              'notes.md': ['Initial notes\n', 'Edited notes\n'].map(digest),
            },
          });
        };

        it.each([
          ['applied', undefined], ['proposal_generated', undefined],
          ['proposal_generated', 'Initial README content\nPre-existing work\n'],
        ] as const)('finishes a run stopped at %s without stashing its edits (earlier work: %s)', async (step, original) => {
          await interrupt(step, original);
          const before = await gitState();
          const report = await runAgenticCodingCell({ resume: 'r1', applyEdits: true, runVerification: true });
          expect(report.blockedReasons).toEqual([]);
          expect(report.status).toBe('verified');
          expect([await readme(), await notes()]).toEqual([
            (original ?? 'Initial README content\n').replace('Initial', 'Edited'), 'Edited notes\n',
          ]);
          expect(await gitState()).toEqual(before);
          expect(await loadCheckpoint('r1')).toMatchObject({ step: 'verified', contract: { riskLevel: 'high' } });
        });

        it('gives back the earlier work when the checks of the resumed run fail', async () => {
          const original = 'Initial README content\nPre-existing work\n';
          await interrupt('proposal_generated', original);
          const saved = (await loadCheckpoint('r1'))!;
          await saveCheckpoint({ ...saved, contract: { ...saved.contract, verification: ['node -e "process.exit(1)"'] } });
          const report = await runAgenticCodingCell({ resume: 'r1', applyEdits: true, runVerification: true });
          expect(report.status).toBe('blocked');
          expect([await readme(), await notes()]).toEqual([original, 'Initial notes\n']);
          expect(await git('stash', 'list')).toBe('');
        });

        it('refuses to leave unverified edits in place, and stays resumable', async () => {
          await interrupt('proposal_generated');
          const saved = await loadCheckpoint('r1');
          const report = await runAgenticCodingCell({ resume: 'r1', applyEdits: true, runVerification: false });
          expect(report.status).toBe('blocked');
          expect(report.blockedReasons.join(' ')).toContain('--run-verification');
          expect([await readme(), await notes()]).toEqual(['Edited README content\n', 'Initial notes\n']);
          expect(await loadCheckpoint('r1')).toEqual(saved);
        });
      });

      it.each([
        ['checks only', 'node --version', 'verified'], ['a failing check', 'node -e "process.exit(1)"', 'verification_failed'],
        ['pending edits', 'node --version', 'blocked'],
      ])('never touches git without permission to write: %s', async (name, command, status) => {
        await fs.writeFile(path.join(tempRepo, 'README.md'), 'Initial README content\nPre-existing work\n');
        const state = async () => [await git('reflog'), await git('branch'), await git('stash', 'list'), await readme()];
        const before = await state();
        const report = await runAgenticCodingCell({
          contract: contract({ verification: [command], ...(name === 'pending edits' ? {} : { edits: [] }) }),
          runVerification: true, runId: 'check-only',
        });
        expect(report.status).toBe(status);
        expect(report.rollback).toBeUndefined();
        expect(await state()).toEqual(before);
      });

      it.each([undefined, 'r1'])('keeps an earlier sandbox branch (runId=%s)', async runId => {
        const branch = `tmp-self-improve-${runId ?? 'default'}`;
        const original = await git('branch', '--show-current');
        await git('checkout', '-b', branch);
        await git('commit', '--allow-empty', '-m', 'earlier result');
        const kept = await git('rev-parse', 'HEAD');
        await git('checkout', original);
        const report = await runAgenticCodingCell({
          contract: contract({ verification: ['node -e "process.exit(1)"'] }), applyEdits: true, runVerification: true, ...(runId ? { runId } : {}),
        });
        expect(report).toMatchObject({ status: 'blocked', rollback: 'restored' });
        expect(await git('rev-parse', branch)).toBe(kept);
        expect(await git('branch', '--show-current')).toBe(original);
        expect((await git('branch', '--list', 'tmp-self-improve-*')).split('\n')).toHaveLength(1);
      });

      it.skipIf(process.platform === 'win32')('does not run a diff program of the repository during a rollback', async () => {
        const marker = path.join(tempRoot, 'diff-ran');
        const program = path.join(tempRoot, 'diff.sh');
        await fs.writeFile(program, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
        await git('config', 'diff.external', program);
        const report = await runAgenticCodingCell({ contract: contract(), applyEdits: true, runId: 'safe-diff' });
        expect(report).toMatchObject({ status: 'edited', rollback: 'restored' });
        await expect(fs.access(marker)).rejects.toThrow();
        expect(auditLogger.getEntriesByAction('self_improvement').some(log => log.details?.includes('+Edited README content'))).toBe(true);
      });

      it.each(['folder', 'tag'])('does not mistake a %s for the lost original branch', async kind => {
        await fs.mkdir(path.join(tempRepo, 'docs'));
        await fs.writeFile(path.join(tempRepo, 'docs/page.md'), 'page\n');
        await git('add', 'docs/page.md');
        await git('commit', '-m', 'docs');
        const name = kind === 'folder' ? 'docs' : 'release';
        await git('checkout', '-b', name);
        if (kind === 'tag') await git('tag', name);
        await fs.writeFile(path.join(tempRepo, 'README.md'), 'Initial README content\nPre-existing work\n');
        const write = fs.writeFile;
        vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
          if (String(data).startsWith('Edited')) await git('branch', '-D', name);
          return write(file, data, options);
        });
        const report = await runAgenticCodingCell({ contract: contract(), applyEdits: true, runId: 'lost-branch' });
        expect(report).toMatchObject({ status: 'blocked', rollback: 'failed' });
        expect(await git('stash', 'list')).toContain('lost-branch');
        expect(await git('branch', '--list', 'tmp-self-improve-lost-branch')).not.toBe('');
      });

      it('returns to an original branch that shares its name with a tag', async () => {
        await git('checkout', '-b', 'release');
        await git('tag', 'release');
        const report = await runAgenticCodingCell({ contract: contract(), applyEdits: true, runId: 'same-name' });
        expect(report).toMatchObject({ status: 'edited', rollback: 'restored' });
        expect(await git('branch', '--show-current')).toBe('release');
      });

      it('runs a task in several steps as one approved run', async () => {
        const confirm = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
        const chat = vi.spyOn(CodeBuddyClient.prototype, 'chat');
        const report = await runAgenticCodingCell({
          contract: contract({ task: 'Step 1 revise the README then step 2 check it', edits: [] }),
          applyEdits: true, runVerification: true, runId: 'steps',
        });
        expect(report.status).toBe('blocked');
        expect(confirm).toHaveBeenCalledTimes(1);
        // The rules of the repository are still checked, but nothing splits the task.
        expect(chat.mock.calls.filter(([messages]) => !JSON.stringify(messages).includes('scope compliance'))).toEqual([]);
        expect(process.env.CODEBUDDY_SELF_IMPROVEMENT).toBeUndefined();
      });

      it('does not continue a self-improvement saved as separate subtasks', async () => {
        await saveCheckpoint({
          runId: 'r1', step: 'decomposed', contract: contract({ edits: [] }), timestamp: new Date().toISOString(),
          options: { runId: 'r1', applyEdits: true, runVerification: true },
          subtasks: [contract(), contract()], currentSubtaskIndex: 0, reports: [],
        });
        const saved = await loadCheckpoint('r1');
        const before = await git('reflog');
        const report = await runAgenticCodingCell({ resume: 'r1', applyEdits: true, runVerification: true });
        expect(report.status).toBe('blocked');
        expect(report.blockedReasons.join(' ')).toContain('start a new run');
        expect(await git('reflog')).toBe(before);
        expect(await loadCheckpoint('r1')).toEqual(saved);
      });

      it.skipIf(process.platform === 'win32')('recognizes its own repository behind a link', async () => {
        const link = path.join(tempRoot, 'linked-repo');
        await fs.symlink(tempRepo, link);
        const confirm = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
        const report = await runAgenticCodingCell({ contract: contract({ repo: link }), applyEdits: true });
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(report.status).toBe('blocked');
        expect(await readme()).toBe('Initial README content\n');
      });
    });

    it('reports the rollback of an apply-only run and leaves the original file', async () => {
      vi.spyOn(process, 'cwd').mockReturnValue(tempRepo);
      vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
      const taskFile = path.join(tempRoot, 'task.json');
      await fs.writeFile(taskFile, JSON.stringify({
        repo: tempRepo, task: 'Revise the README', allowedPaths: ['README.md'],
        verification: ['node --version'], riskLevel: 'low',
      }));
      const editProposalFile = path.join(tempRoot, 'proposal.json');
      await fs.writeFile(editProposalFile, JSON.stringify({
        summary: 'Revise text',
        edits: [{ type: 'replace_text', path: 'README.md', find: 'Initial', replace: 'Edited' }],
      }));
      const report = await runAgenticCodingCell({ taskFile, editProposalFile, applyEdits: true, runId: 'apply-only' });
      expect(report).toMatchObject({ status: 'edited', rollback: 'restored' });
      expect(await fs.readFile(path.join(tempRepo, 'README.md'), 'utf8')).toBe('Initial README content\n');
    });

    it('accepts a required approval decision file as the self-improvement approval source', async () => {
      vi.spyOn(process, 'cwd').mockReturnValue(tempRepo);

      const taskFile = path.join(tempRoot, 'task.json');
      const approvalDecisionFile = path.join(tempRoot, 'approval-decision.json');
      const contract = {
        repo: tempRepo,
        task: 'Fix the README formatting',
        allowedPaths: ['README.md'],
        verification: ['node --version'],
        riskLevel: 'low',
        edits: [{
          type: 'replace_text',
          path: 'README.md',
          find: 'Initial README content',
          replace: 'Modified README content'
        }]
      };
      await fs.writeFile(taskFile, JSON.stringify(contract, null, 2), 'utf8');
      await fs.writeFile(approvalDecisionFile, JSON.stringify({
        kind: 'agentic-coding-approval-decision',
        schemaVersion: 1,
        decision: 'approved',
        reviewer: 'qa-reviewer',
        reason: 'Test approval for a bounded self-improvement fixture',
      }, null, 2), 'utf8');

      const confirmationService = ConfirmationService.getInstance();
      const spyConfirm = vi.spyOn(confirmationService, 'requestConfirmation');

      const report = await runAgenticCodingCell({
        taskFile,
        approvalDecisionFile,
        applyEdits: true,
        requireApproval: true,
        runVerification: true,
        runId: 'decision-test'
      });

      expect(spyConfirm).not.toHaveBeenCalled();
      expect(report.status).toBe('verified');
      expect(report.approvalDecision?.decision).toBe('approved');

      const readmeContent = await fs.readFile(path.join(tempRepo, 'README.md'), 'utf8');
      expect(readmeContent).toContain('Modified README content');
    });

    it('keeps sandbox branch and logs allow if verification loop succeeds', async () => {
      vi.spyOn(process, 'cwd').mockReturnValue(tempRepo);

      const taskFile = path.join(tempRoot, 'task.json');
      const contract = {
        repo: tempRepo,
        task: 'Fix the README formatting',
        allowedPaths: ['README.md'],
        verification: ['node --version'], // successful verification command
        riskLevel: 'low',
        edits: [{
          type: 'replace_text',
          path: 'README.md',
          find: 'Initial README content',
          replace: 'Modified README content'
        }]
      };
      await fs.writeFile(taskFile, JSON.stringify(contract, null, 2), 'utf8');

      const confirmationService = ConfirmationService.getInstance();
      vi.spyOn(confirmationService, 'requestConfirmation').mockResolvedValue({
        confirmed: true
      });

      const report = await runAgenticCodingCell({
        taskFile,
        applyEdits: true,
        runVerification: true,
        runId: 'success-test'
      });

      expect(report.status).toBe('verified');

      // Check if audit logs show allow
      const logs = auditLogger.getEntriesByAction('self_improvement');
      const allowLog = logs.find(log => log.decision === 'allow');
      expect(allowLog).toBeDefined();
      expect(allowLog?.details).toContain('Self-improvement verified successfully');

      // Check if active branch is the sandbox branch
      const { stdout: branchOut } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: tempRepo });
      expect(branchOut.trim()).toBe('tmp-self-improve-success-test');

      // Check if README.md has the modified content
      const readmeContent = await fs.readFile(path.join(tempRepo, 'README.md'), 'utf8');
      expect(readmeContent).toContain('Modified README content');
    });
  });
});

// Imports and function declarations are hoisted. They stay at the end so the
// examined gitleaks fixture above keeps its line.
import { resolveExecutable } from '../../../src/utils/command-exists.js';

// The inventory runs Git with PATH reduced to the wrapper directory. Resolve
// the real executable before installing the wrapper, even for that invocation.
function realGitForShell(): string {
  const git = resolveExecutable('git');
  if (!git || !path.isAbsolute(git)) throw new Error('Expected an absolute path to Git');
  return "'" + git.replaceAll("'", "'\\''") + "'";
}
