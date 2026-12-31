import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ToolHandler,
  normalizeHallucinatedLocalToolCall,
} from '../../src/agent/tool-handler.js';
import { evaluatePolicyEval } from '../../src/observability/policy-evals.js';
import {
  buildRunTrajectoryExport,
  renderRunTrajectoryExport,
} from '../../src/observability/run-trajectory-export.js';
import { RunStore } from '../../src/observability/run-store.js';
import { runLearningRetrospective } from '../../src/agent/learning-agent.js';
import { resetToolFilter, setToolFilter } from '../../src/utils/tool-filter.js';
import { removeTestDir } from '../helpers/tmp.js';
import { getOperatingModeManager } from '../../src/agent/operating-modes.js';

function makeHandler(): {
  handler: ToolHandler;
  checkpointBeforeCreate: ReturnType<typeof vi.fn>;
  executeHooks: ReturnType<typeof vi.fn>;
} {
  const checkpointBeforeCreate = vi.fn();
  const executeHooks = vi.fn().mockResolvedValue([]);
  const handler = new ToolHandler({
    checkpointManager: {
      checkpointBeforeCreate,
      checkpointBeforeEdit: vi.fn(),
    } as never,
    hooksManager: {
      executeHooks,
    } as never,
    marketplace: {
      executeTool: vi.fn(),
    } as never,
    repairCoordinator: {
      isRepairEnabled: vi.fn(() => false),
    } as never,
  });

  return { handler, checkpointBeforeCreate, executeHooks };
}

describe('ToolHandler active tool filter enforcement', () => {
  const tempStores: Array<{ dir: string; store: RunStore; runIds: string[] }> = [];

  afterEach(async () => {
    getOperatingModeManager().setMode('balanced');
    resetToolFilter();
    for (const item of tempStores.splice(0)) {
      for (const runId of item.runIds) {
        try {
          item.store.endRun(runId, 'cancelled');
        } catch {
          // Ignore already-ended runs.
        }
      }
      item.store.dispose();
      // endRun()/dispose() return before the journal file is closed; Windows CI
      // then failed ENOTEMPTY on the run directory (PR #226, 2026-09-24).
      await item.store.whenStreamsClosed();
      removeTestDir(item.dir);
    }
    (RunStore as unknown as { _instance: RunStore | null })._instance = null;
  });

  it('recognizes both unknown tool messages from the real handler', async () => {
    const { handler } = makeHandler();
    const { ConfirmationService } = await import('../../src/utils/confirmation-service.js');
    const approve = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
    const name = 'fixture_missing';
    const call = { id: 'fixture', type: 'function' as const, function: { name, arguments: '{}' } };
    try {
      expect((await handler.executeTool(call)).error).toMatch(/^Unknown tool: fixture_missing\./);
      const has = vi.spyOn(handler['registry'], 'has').mockReturnValue(true);
      try {
        expect((await handler.executeTool(call)).error).toBe('Tool "fixture_missing" not found in registry');
      } finally { has.mockRestore(); }
    } finally { approve.mockRestore(); }
  });

  it('blocks even read tools in ask mode before hooks or registry dispatch', async () => {
    getOperatingModeManager().setMode('ask');
    const { handler, executeHooks } = makeHandler();
    const result = await handler.executeTool({ id: 'ask-read', type: 'function', function: {
      name: 'view_file', arguments: JSON.stringify({ path: 'app.js' }),
    } });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('ask') });
    expect(executeHooks).not.toHaveBeenCalled();
  });

  function installTempRunStore(): { store: RunStore; runIds: string[]; dir: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-handler-filter-'));
    const store = new RunStore(dir);
    const runIds: string[] = [];
    tempStores.push({ dir, store, runIds });
    (RunStore as unknown as { _instance: RunStore | null })._instance = store;
    return { store, runIds, dir };
  }

  it('blocks hidden mutation tools before registry execution side effects', async () => {
    setToolFilter({
      enabledPatterns: ['view_file'],
      disabledPatterns: [],
    });
    const { handler, checkpointBeforeCreate, executeHooks } = makeHandler();

    const result = await handler.executeTool({
      id: 'call-filtered-create',
      type: 'function',
      function: {
        name: 'create_file',
        arguments: JSON.stringify({
          path: 'should-not-be-created.txt',
          content: 'blocked',
        }),
      },
    });

    expect(result).toEqual({
      success: false,
      error: 'Tool "create_file" is disabled by the active tool filter and was not executed.',
    });
    expect(checkpointBeforeCreate).not.toHaveBeenCalled();
    expect(executeHooks).not.toHaveBeenCalled();
  });

  it('feeds a blocked read and a successful read into the retrospective', async () => {
    const { store, runIds, dir } = installTempRunStore();
    fs.writeFileSync(path.join(dir, 'calcul.py'), 'print(1)');
    const runId = store.startRun('read a file', { channel: 'test' });
    runIds.push(runId);
    const { handler } = makeHandler();
    handler.setRunId(runId);
    handler.setWorkingDirectory(dir);
    setToolFilter({ enabledPatterns: ['search'], disabledPatterns: [] });
    const blocked = await handler.executeTool({ id: 'bad', type: 'function', function: { name: 'view_file', arguments: JSON.stringify({ path: '/with/calcul.py' }) } });
    resetToolFilter();
    const good = await handler.executeTool({ id: 'good', type: 'function', function: { name: 'view_file', arguments: JSON.stringify({ path: path.join(dir, 'calcul.py') }) } });
    expect(blocked.success).toBe(false);
    expect(good.success).toBe(true);
    store.endRun(runId, 'completed');
    runIds.splice(runIds.indexOf(runId), 1);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(store.getRun(runId)?.metrics.toolCallCount).toBe(2);
    const result = await runLearningRetrospective(store, runId, { force: true, workDir: dir, materializeSkillCandidates: false, saveArtifacts: false });
    expect(result.retrospective?.frictionPoints.filter(p => p.toolName === 'view_file')).toHaveLength(1);
    expect(result.retrospective?.lessonCandidates.length).toBeGreaterThan(0);
  });

  it('blocks hidden streaming bash execution before command launch', async () => {
    setToolFilter({
      enabledPatterns: ['view_file'],
      disabledPatterns: [],
    });
    const { handler } = makeHandler();

    const stream = handler.executeToolStreaming({
      id: 'call-filtered-bash',
      type: 'function',
      function: {
        name: 'bash',
        arguments: JSON.stringify({ command: 'echo should-not-run' }),
      },
    });

    const result = await stream.next();

    expect(result.done).toBe(true);
    expect(result.value).toEqual({
      success: false,
      error: 'Tool "bash" is disabled by the active tool filter and was not executed.',
    });
  });

  it('records active filter blocks as failed calls in run telemetry', async () => {
    setToolFilter({
      enabledPatterns: ['view_file'],
      disabledPatterns: [],
    });
    const { store, runIds } = installTempRunStore();
    const runId = store.startRun('Profile safe tool filter block', {
      channel: 'test',
      tags: ['profile:safe'],
    });
    runIds.push(runId);
    const { handler } = makeHandler();
    handler.setRunId(runId);

    const result = await handler.executeTool({
      id: 'call-filtered-telemetry',
      type: 'function',
      function: {
        name: 'create_file',
        arguments: JSON.stringify({
          path: 'blocked-by-filter.txt',
          content: 'blocked',
        }),
      },
    });

    expect(result.success).toBe(false);
    store.endRun(runId, 'completed');
    runIds.splice(runIds.indexOf(runId), 1);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const events = store.getEvents(runId);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'decision',
          data: expect.objectContaining({
            kind: 'tool_filter_block',
            source: 'active_tool_filter',
            toolName: 'create_file',
            toolCallId: 'call-filtered-telemetry',
          }),
        }),
        expect.objectContaining({
          type: 'tool_result',
          data: expect.objectContaining({
            blockedBy: 'active_tool_filter',
            success: false,
            toolName: 'create_file',
          }),
        }),
      ]),
    );
    expect(events.some((event) => event.type === 'tool_call')).toBe(true);

    const trajectory = buildRunTrajectoryExport(runId, { store });
    expect(trajectory?.toolCalls).toEqual([expect.objectContaining({ toolName: 'create_file' })]);
    expect(trajectory?.toolResults).toEqual([
      expect.objectContaining({
        error: expect.stringContaining('disabled by the active tool filter'),
        success: false,
        toolName: 'create_file',
      }),
    ]);
    const policyEval = evaluatePolicyEval('safe-profile-no-mutation', trajectory!);
    expect(policyEval?.passed).toBe(true);
    expect(renderRunTrajectoryExport(trajectory!)).toContain(
      'tool_filter_block create_file source=active_tool_filter',
    );
  });
});

describe('normalizeHallucinatedLocalToolCall', () => {
  it('maps local model bash execution aliases to the bash tool', () => {
    expect(
      normalizeHallucinatedLocalToolCall('bash_tool:execute', { cmd: 'echo OK' })
    ).toEqual({
      toolName: 'bash',
      args: { cmd: 'echo OK', command: 'echo OK' },
    });

    expect(
      normalizeHallucinatedLocalToolCall('thought-tool:execute_command', {
        shell_command: 'pwd',
      })
    ).toEqual({
      toolName: 'bash',
      args: { shell_command: 'pwd', command: 'pwd' },
    });
  });

  it('maps noisy local write-file aliases to create_file', () => {
    expect(
      normalizeHallucinatedLocalToolCall(
        'thought|<|channel>thought\n<channel|><|tool_call>call:bash_tool:write_file',
        {
          filename: 'goal-real-tool.txt',
          text: 'REAL_TOOL_OK',
        }
      )
    ).toEqual({
      toolName: 'create_file',
      args: {
        filename: 'goal-real-tool.txt',
        text: 'REAL_TOOL_OK',
        path: 'goal-real-tool.txt',
        content: 'REAL_TOOL_OK',
      },
    });
  });

  it('maps timestamped local thought tool wrappers to real tools', () => {
    expect(
      normalizeHallucinatedLocalToolCall(
        'thought_tool_call_20241030_181659_476490.write_file',
        {
          filename: 'a.txt',
          text: 'GEMMA_A_OK',
        }
      )
    ).toEqual({
      toolName: 'create_file',
      args: {
        filename: 'a.txt',
        text: 'GEMMA_A_OK',
        path: 'a.txt',
        content: 'GEMMA_A_OK',
      },
    });

    expect(
      normalizeHallucinatedLocalToolCall(
        'thought_tool_call_20241030_181659_476490.create_file',
        {
          path: 'b.txt',
          content: 'GEMMA_B_OK',
        }
      )
    ).toEqual({
      toolName: 'create_file',
      args: {
        path: 'b.txt',
        content: 'GEMMA_B_OK',
      },
    });

    expect(
      normalizeHallucinatedLocalToolCall(
        'thought_tool_call_20241030_181659_476490.bash',
        {
          cmd: 'printf 42 > answer.txt',
        }
      )
    ).toEqual({
      toolName: 'bash',
      args: {
        cmd: 'printf 42 > answer.txt',
        command: 'printf 42 > answer.txt',
      },
    });

    expect(
      normalizeHallucinatedLocalToolCall(
        'thought_tool_call_20241030_181659_476490.read_file',
        {
          filename: 'answer.txt',
        }
      )
    ).toEqual({
      toolName: 'view_file',
      args: {
        filename: 'answer.txt',
        path: 'answer.txt',
      },
    });
  });

  it('leaves normal tool names alone', () => {
    expect(normalizeHallucinatedLocalToolCall('create_file', { path: 'x', content: 'y' }))
      .toBeNull();
  });
});
