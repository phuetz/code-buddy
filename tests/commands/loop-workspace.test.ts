import { Command } from 'commander';
import path from 'node:path';
import fs from 'node:fs';
import { expect, it, vi } from 'vitest';
import { RunStore } from '../../src/observability/run-store.js';
import { createLoopCommand } from '../../src/commands/loop-cli.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

trustProjectFixtures();
vi.mock('../../src/commands/llm-provider-resolution.js', () => ({
  resolveCommandProvider: () => ({ providerLabel: 'fixture', model: 'fixture' }),
}));
vi.mock('../../src/agent/codebuddy-agent.js', () => ({
  CodeBuddyAgent: class { setRunId() {} },
}));
vi.mock('../../src/agent/dev-loop/dev-loop.js', () => ({
  makeShellVerifier: vi.fn(),
  runDevLoop: async () => ({ status: 'done', turnsUsed: 1, costUsd: 0, lastVerifierVerdict: 'CONFIRMED' }),
}));

it('runs buddy loop in the directory chosen by the parent command', async () => {
  const cwd = process.cwd();
  const exitCode = process.exitCode;
  const dir = makeTmpDir('fixture-loop-');
  const target = path.join(dir, 'fixture project');
  fs.mkdirSync(target);
  const store = new RunStore(path.join(dir, 'runs'));
  vi.stubEnv('CODEBUDDY_LEARNING_FINALIZE', 'true');
  vi.stubEnv('CODEBUDDY_LEARNING_AGENT', 'false');
  vi.spyOn(RunStore, 'getInstance').mockReturnValue(store);
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  try {
    process.chdir(dir);
    const command = new Command().exitOverride().option('-d, --directory <dir>');
    command.addCommand(createLoopCommand().exitOverride());
    await command.parseAsync(['node', 'buddy', '-d', 'fixture project', 'loop', 'fixture']);
    expect(exit).toHaveBeenCalledWith(0);
    expect(fs.realpathSync(process.cwd())).toBe(fs.realpathSync(target));
    expect(store.listRuns()[0]).toMatchObject({ status: 'completed', metadata: { cwd: process.cwd() } });
  } finally {
    process.exitCode = exitCode;
    process.chdir(cwd);
    store.dispose();
    await store.whenStreamsClosed();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    removeTmpDir(dir);
  }
});
