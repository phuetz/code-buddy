import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpawnSubagentExecuteTool } from '../../src/tools/registry/advanced-tools.js';
import { ParallelAgentTool } from '../../src/tools/registry/parallel-tools.js';

const { run, runParallel } = vi.hoisted(() => ({
  run: vi.fn().mockResolvedValue({ success: true, output: 'finished' }),
  runParallel: vi.fn().mockResolvedValue({ success: true, completedCount: 1, results: new Map() }),
}));

vi.mock('../../src/agent/subagents.js', () => ({
  Subagent: class { run = run; },
  PREDEFINED_SUBAGENTS: { explorer: {} },
  getParallelSubagentRunner: () => ({ runParallel }),
}));

const task = { type: 'explorer', task: 'Inspect the fixture' };
const isolatedTask = { ...task, isolation: 'worktree' };

describe('conversational subagent isolation requests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('GROK_API_KEY', 'offline-fixture');
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['single', new SpawnSubagentExecuteTool(), isolatedTask],
    ['parallel in spawn_subagent', new SpawnSubagentExecuteTool(), { ...task, parallel: true, tasks: [isolatedTask] }],
    ['parallel top level', new ParallelAgentTool(), { isolation: 'worktree', tasks: [task] }],
    ['mixed parallel batch', new ParallelAgentTool(), { tasks: [task, isolatedTask] }],
  ])('refuses %s worktree isolation before launching any agent', async (_label, tool, input) => {
    const result = await tool.execute(input);

    expect.soft(run).not.toHaveBeenCalled();
    expect.soft(runParallel).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/worktree isolation.*unavailable/i) });
  });

  it('runs a single or parallel request without an isolation requirement', async () => {
    await expect(new SpawnSubagentExecuteTool().execute(task)).resolves.toMatchObject({ success: true });
    await expect(new ParallelAgentTool().execute({ tasks: [task] })).resolves.toMatchObject({ success: true });
    expect(run).toHaveBeenCalledOnce();
    expect(runParallel).toHaveBeenCalledOnce();
  });
});
