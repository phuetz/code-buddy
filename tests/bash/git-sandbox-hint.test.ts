import { afterEach, expect, it, vi } from 'vitest';
import { formatFailedProcessOutput } from '../../src/tools/bash/failure-diagnostic.js';
import { describeSandboxAttempt } from '../../src/tools/bash/unconfined-escalation.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
afterEach(() => vi.unstubAllEnvs());

it.each(['git add -- preuve.txt', 'git commit -m preuve', 'git -C /repo status', 'git log -1', 'git diff', 'git push', 'git checkout other', 'git stash'])('names native git and its schema after a headless refusal: %s', async command => {
  vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
  const service = new ConfirmationService();
  for (const operationType of ['bash', 'tool'] as const) {
    const result = await service.requestConfirmation({
      operation: 'Execute tool: bash', filename: command, toolName: 'bash',
      toolArgs: { command }, forcePrompt: true,
    }, operationType);
    expect(result.confirmed).toBe(false);
    expect(result.feedback).toContain('native git tool');
    expect(result.feedback).toContain('"operation":"add"');
    expect(result.feedback).toContain('"files":["preuve.txt"]');
    expect(result.feedback).toContain('"operation":"commit"');
    expect(result.feedback).toContain('"message"');
  }
});

it.each(['fatal: not a git repository: /repo/.git/worktrees/linked', 'fatal: unable to access repository', 'fatal: bad revision HEAD'])('names native git for the whole family of sandbox Git failures: %s', diagnostic => {
  expect(formatFailedProcessOutput('', diagnostic, 128, 'sandbox:landlock')).toContain('native git tool');
  expect(describeSandboxAttempt({ stdout: '', stderr: diagnostic, exitCode: 128, backend: 'landlock' })).toContain('native git tool');
});
it('points a sandboxed Git metadata write refusal to the native git tool', () => {
  const stderr = "fatal: Unable to create '/repo/.git/index.lock': Read-only file system";
  expect(formatFailedProcessOutput('', stderr, 128, 'sandbox:landlock')).toContain('native git tool');
  const description = describeSandboxAttempt({ stdout: '', stderr, exitCode: 128, backend: 'landlock' });
  expect(description).toContain('native git tool');
  expect(description).not.toContain('Running it again outside');
});
it('does not turn unrelated errors into a Git hint', () => {
  expect(formatFailedProcessOutput('', 'test failed', 1, 'sandbox:landlock')).not.toContain('native git tool');
});
