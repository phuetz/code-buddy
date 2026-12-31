import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockAutoFix = vi.fn();

vi.mock('../../../src/security/project-env.js', () => ({ loadProjectEnv: vi.fn() }));
vi.mock('../../../src/commands/llm-provider-resolution.js', () => ({
  resolveCommandProvider: () => ({ model: 'test' }),
}));
vi.mock('../../../src/agent/codebuddy-agent.js', () => ({
  CodeBuddyAgent: class {
    systemPromptReady = Promise.resolve();
    dispose() {}
    async *processUserMessageStream() {}
  },
}));
vi.mock('../../../src/integrations/ci-autofix-pipeline.js', () => ({
  getCIAutoFixPipeline: () => ({
    setLLMCallback: vi.fn(),
    autoFix: mockAutoFix,
  }),
}));
vi.mock('../../../src/commands/dev/golden-path.js', () => ({
  workflowExitCode: vi.fn(),
  loadCiLogContent: async ({ log }: { log?: string }) => {
    if (!log) throw new Error('No CI log provided');
    return 'CI failed';
  },
}));
vi.mock('../../../src/tools/bash/index.js', () => ({
  BashTool: class {
    async execute() { return { success: false }; }
  },
}));
vi.mock('../../../src/skills/registry.js', () => ({ resetSkillRegistry: vi.fn() }));
vi.mock('../../../src/mcp/mcp-client.js', () => ({ resetMCPClient: vi.fn() }));
vi.mock('../../../src/observability/run-store.js', () => ({ getActiveRunStore: () => undefined }));

import { registerDevCommands } from '../../../src/commands/dev/index.js';

function registeredDevCommand(name: string): Command {
  const program = new Command();
  program.exitOverride();
  registerDevCommands(program);
  const dev = program.commands.find((command) => command.name() === 'dev');
  const command = dev?.commands.find((candidate) => candidate.name() === name);
  if (!command) throw new Error(`Missing dev ${name} command`);
  return command;
}

describe('buddy dev command validation', () => {
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    mockAutoFix.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
  });

  it('sets a failing exit code when automatic CI repair fails', async () => {
    mockAutoFix.mockResolvedValue({ success: false, attempts: [] });
    const program = new Command();
    program.exitOverride();
    registerDevCommands(program);

    await program.parseAsync(['node', 'buddy', 'dev', 'fix-ci', '--auto', '--log', 'unused.log']);

    expect(process.exitCode).toBe(1);
  });

  it.each(['123', ''])('rejects --run %j when automatic CI repair is disabled', async (id) => {
    const program = new Command();
    program.exitOverride();
    registerDevCommands(program);

    await program.parseAsync(['node', 'buddy', 'dev', 'fix-ci', '--run', id]);

    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/--run.*--auto/i));
    expect(process.exitCode).toBe(1);
  });

  it.each([
    ['--type', 'security'],
    ['--write-policy', 'none'],
  ])('rejects invalid %s values during option parsing', (flag, value) => {
    const command = registeredDevCommand('run');
    const option = command.options.find((candidate) => candidate.long === flag);

    expect(() => option?.parseArg?.(value, undefined)).toThrow(/invalid/i);
  });

  it('rejects an invalid issue write policy during option parsing', () => {
    const command = registeredDevCommand('issue');
    const option = command.options.find((candidate) => candidate.long === '--write-policy');

    expect(() => option?.parseArg?.('none', undefined)).toThrow(/invalid/i);
  });
});
