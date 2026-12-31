import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { getCheckpointManager, resetCheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import { approveUnknownForms } from '../helpers/unknown-form-approval.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

const execution = vi.hoisted(() => ({ action: 'allow', cwd: '', spawn: vi.fn() }));
vi.mock('child_process', async importOriginal => ({ ...await importOriginal<typeof import('child_process')>(), spawn: execution.spawn }));
vi.mock('../../src/tools/bash/execution-policy.js', () => ({
  workspaceSandboxIssue: async () => null,
  evaluateShellExecution: async () => ({ action: execution.action, reason: 'fixture policy', approvalKey: 'fixture' }),
  executableIdentitiesStillMatch: () => true,
  isSandboxBoundaryFailure: () => false,
  executeInWorkspaceSandbox: async (_command: string, cwd: string) => {
    fs.unlinkSync(path.join(cwd, 'target.txt'));
    return { available: true, result: { stdout: '', stderr: '', exitCode: 0, backend: 'fixture', timedOut: false } };
  },
}));
vi.mock('../../src/tools/bash/rtk-rewrite.js', () => ({ rewriteCommandWithRtk: async (command: string) => ({ command, rewritten: false }) }));
let dir: string; let tool: BashTool;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-cp-'));
  for (const name of ['a', 'b']) { fs.mkdirSync(path.join(dir, name)); fs.writeFileSync(path.join(dir, name, 'target.txt'), name); }
  execution.cwd = path.join(dir, 'b');
  ConfirmationService.getInstance().setSessionFlag('bashCommands', true);
  resetCheckpointManager(); tool = new BashTool();
  await tool.execute(`cd ${path.join(dir, 'a')}`);
  execution.spawn.mockImplementation((_file, _args, options) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(), pid: undefined, exitCode: 0 });
    setImmediate(() => { fs.unlinkSync(path.join(options.cwd, 'target.txt')); child.emit('close', 0); });
    return child;
  });
});
afterEach(() => { tool.dispose(); resetCheckpointManager(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
it.each([
  ['buffered', 'allow'], ['buffered', 'sandbox'], ['streaming', 'allow'], ['streaming', 'sandbox'],
])('captures the effective cwd before %s/%s execution', async (mode, action) => {
  const review = process.platform === 'win32' ? approveUnknownForms() : undefined;
  execution.action = action;
  if (mode === 'buffered') {
    expect((await tool.execute('rm target.txt', 1000, execution.cwd)).success).toBe(true);
  } else {
    const stream = tool.executeStreaming('rm target.txt', 1000, execution.cwd);
    let step = await stream.next(); while (!step.done) step = await stream.next();
    expect(step.value.success).toBe(true);
  }
  if (review) expect(review).toHaveBeenCalledWith(
    expect.objectContaining({ localTerminalOnly: true, forcePrompt: true, filename: 'rm target.txt' }), 'bash',
  );
  expect(fs.existsSync(path.join(execution.cwd, 'target.txt'))).toBe(false);
  const manager = getCheckpointManager();
  expect(manager.getCheckpoints().flatMap(cp => cp.files.map(file => file.path))).toEqual([path.join(execution.cwd, 'target.txt')]);
  expect(manager.rewindToLast().success).toBe(true);
  expect(fs.readFileSync(path.join(execution.cwd, 'target.txt'), 'utf8')).toBe('b');
  expect(fs.readFileSync(path.join(dir, 'a', 'target.txt'), 'utf8')).toBe('a');
});
it('does not advertise a checkpoint under the wrong cwd for a cd chain', async () => {
  const { checkpointDestructiveTargets } = await import('../../src/tools/bash/destructive-checkpoints.js');
  const { logger } = await import('../../src/utils/logger.js');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  checkpointDestructiveTargets('cd elsewhere && rm target.txt', execution.cwd);
  expect(getCheckpointManager().getCheckpoints()).toEqual([]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('checkpoint unavailable'));
});
