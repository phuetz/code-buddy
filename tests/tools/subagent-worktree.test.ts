import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import type { ChatOptions, CodeBuddyMessage, CodeBuddyResponse, CodeBuddyToolCall } from '../../src/codebuddy/client.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { getToolRegistry } from '../../src/tools/registry.js';
import { getFormalToolRegistry } from '../../src/tools/registry/index.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { initializeGitFixture, isolateGitFixtureConfig } from '../helpers/git-fixture.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const filename = 'sentinel.txt';
const contents = 'written by the child\n';
const task = { type: 'documenter', task: 'Write the marker.', isolation: 'worktree' };

function call(name: string, args: Record<string, unknown>): CodeBuddyToolCall {
  return { id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function response(message: CodeBuddyResponse['choices'][number]['message']): CodeBuddyResponse {
  return { choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] };
}

describe('conversational subagent worktrees', () => {
  let scratch: string;
  let parent: string;
  let before: string;
  let restoreGit: () => void;
  const chat = vi.fn();
  const reportSubagentRecovery = vi.fn();

  function git(...args: string[]): string {
    return execFileSync('git', args, { cwd: parent, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  function worktrees(): string[] {
    return git('worktree', 'list', '--porcelain', '-z').split('\0')
      .filter(line => line.startsWith('worktree '))
      .map(line => normalize(line.slice('worktree '.length)))
      .slice(1);
  }

  function hashSentinel(): string {
    return createHash('sha256').update(readFileSync(join(parent, filename))).digest('hex');
  }

  function commitFixture(): void {
    git('add', 'base.txt');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture');
  }

  function makeHandler(): ToolHandler {
    const handler = new ToolHandler({
      checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never,
      hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
      marketplace: {} as never,
      repairCoordinator: {} as never,
      subagentClient: { chat, getCurrentModel: () => 'fixture' },
      reportSubagentRecovery,
    });
    handler.restoreWorkingDirectory(parent);
    handler.setConfirmationCallback(async () => true);
    return handler;
  }

  beforeEach(() => {
    scratch = makeTmpDir('cb-subagent-worktree-');
    parent = join(scratch, 'parent');
    mkdirSync(parent);
    restoreGit = isolateGitFixtureConfig();
    vi.stubEnv('CODEBUDDY_HOME', join(scratch, 'profile'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GROK_API_KEY', undefined);
    vi.stubEnv('XAI_API_KEY', undefined);
    getPermissionModeManager().setMode('acceptEdits');
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    initializeGitFixture(parent);
    writeFileSync(join(parent, 'base.txt'), 'tracked fixture\n');
    writeFileSync(join(parent, filename), 'original parent sentinel\n');
    before = hashSentinel();
  });

  afterEach(() => {
    chat.mockReset();
    reportSubagentRecovery.mockClear();
    ConfirmationService.getInstance().dispose();
    resetPermissionModeManager();
    restoreGit();
    vi.unstubAllEnvs();
    removeTestDir(scratch);
  });

  it('advertises isolation and writes the child file in the Git worktree', async () => {
    commitFixture();
    const handler = makeHandler();
    chat.mockResolvedValueOnce(response({
      role: 'assistant',
      content: '',
      tool_calls: [call('create_file', { path: filename, content: contents })],
    })).mockResolvedValueOnce(response({ role: 'assistant', content: 'Marker written.' }));

    const result = await handler.executeTool(call('spawn_subagent', task));
    const schema = getFormalToolRegistry().get('spawn_subagent')?.tool.getSchema();
    expect.soft(schema?.parameters.properties?.isolation).toMatchObject({ enum: ['worktree'] });
    expect.soft(getToolRegistry().getTool('spawn_subagent')?.definition.function.parameters.properties.isolation)
      .toMatchObject({ enum: ['worktree'] });
    expect.soft(result, JSON.stringify(result)).toMatchObject({ success: true });
    expect.soft(hashSentinel()).toBe(before);
    const [child] = worktrees();
    expect(child).toBeDefined();
    expect(readFileSync(join(child!, filename), 'utf8')).toBe(contents);
    expect(chat.mock.calls[0]?.[1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ function: expect.objectContaining({ name: 'create_file' }) }),
    ]));
    expect(chat.mock.calls[1]?.[0]).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', content: expect.stringContaining(join(child!, filename)) }),
    ]));
  });

  it('refuses a mixed batch before either child starts when Git refuses its worktree', async () => {
    const handler = makeHandler();
    const result = await handler.executeTool(call('spawn_parallel_agents', {
      tasks: [{ type: 'explorer', task: 'Shared child.' }, task],
    }));

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/worktree isolation failed/i) });
    expect(chat).not.toHaveBeenCalled();
    expect(worktrees()).toEqual([]);
    expect(hashSentinel()).toBe(before);
  });

  it('uses a distinct worktree for each child in a parallel batch', async () => {
    commitFixture();
    chat.mockImplementation(async (messages: CodeBuddyMessage[]) => {
      if (messages.some(message => message.role === 'tool')) {
        return response({ role: 'assistant', content: 'Marker written.' });
      }
      return response({ role: 'assistant', content: '',
        tool_calls: [call('create_file', { path: filename, content: contents })] });
    });

    const result = await makeHandler().executeTool(call('spawn_parallel_agents', {
      isolation: 'worktree',
      tasks: [{ ...task, id: 'one' }, { ...task, id: 'two' }],
    }));

    expect(result).toMatchObject({ success: true, output: expect.stringContaining('2/2 succeeded') });
    expect(result.output).toContain('[one] Worktree kept:');
    expect(result.output).toContain('[two] Worktree kept:');
    const children = worktrees();
    expect(children).toHaveLength(2);
    for (const child of children) expect(readFileSync(join(child, filename), 'utf8')).toBe(contents);
    expect(hashSentinel()).toBe(before);
  });

  it.each(['provider refusal', 'round limit'])('reports %s and the retained checkout as an error', async (failure) => {
    commitFixture();
    chat.mockResolvedValueOnce(response({
      role: 'assistant', content: '',
      tool_calls: [call('create_file', { path: filename, content: contents })],
    }));
    if (failure === 'provider refusal') {
      chat.mockRejectedValue(new Error('CodeBuddy API error: 400 fixture provider failure'));
    } else {
      chat.mockResolvedValue(response({
        role: 'assistant', content: 'Still working.',
        tool_calls: [call('view_file', { path: filename })],
      }));
    }

    const result = await makeHandler().executeTool(call('spawn_subagent', task));
    const [child] = worktrees();
    expect(result.success).toBe(false);
    const reason = failure === 'provider refusal'
      ? '400 fixture provider failure' : 'Maximum rounds reached without completion';
    expect.soft(result).toMatchObject({ error: expect.stringContaining(reason) });
    expect.soft(result).toMatchObject({ error: expect.stringContaining(`Worktree kept: ${child}`) });
    expect(readFileSync(join(child!, filename), 'utf8')).toBe(contents);
    expect(hashSentinel()).toBe(before);
  });

  it('uses the parent relative directory and keeps the checkout out of git status', async () => {
    mkdirSync(join(parent, 'nested'));
    writeFileSync(join(parent, 'nested', 'tracked.txt'), 'tracked\n');
    git('add', 'nested/tracked.txt');
    commitFixture();
    writeFileSync(join(parent, 'nested', 'tracked.txt'), 'parent-only edit\n');
    const handler = makeHandler();
    handler.restoreWorkingDirectory(join(parent, 'nested'));
    chat.mockResolvedValueOnce(response({
      role: 'assistant', content: '',
      tool_calls: [call('create_file', { path: filename, content: contents })],
    })).mockResolvedValueOnce(response({ role: 'assistant', content: 'Done.' }));

    const result = await handler.executeTool(call('spawn_subagent', task));
    const [child] = worktrees();
    expect(result.success).toBe(true);
    expect.soft(git('status', '--porcelain', '--untracked-files=all')).not.toContain('worktrees/');
    expect(readFileSync(join(child!, 'nested', filename), 'utf8')).toBe(contents);
    expect(readFileSync(join(child!, 'nested', 'tracked.txt'), 'utf8')).toBe('tracked\n');
    expect(hashSentinel()).toBe(before);
  });

  it('gives the shared child its allowed file tools and identifies unavailable shell work', async () => {
    commitFixture();
    chat.mockResolvedValue(response({ role: 'assistant', content: 'Inspected.' }));

    const result = await makeHandler().executeTool(call('spawn_parallel_agents', {
      tasks: [{ id: 'shell', type: 'test-runner', task: 'Run the suite.', isolation: 'worktree' },
        { id: 'read', type: 'explorer', task: 'Inspect the tracked files.' }],
    }));

    expect.soft(result).toMatchObject({
      success: false,
      error: expect.stringMatching(/\[shell\].*bash/i),
    });
    expect.soft(chat).toHaveBeenCalledOnce();
    expect(chat.mock.calls[0]?.[1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ function: expect.objectContaining({ name: 'view_file' }) }),
    ]));
    expect(worktrees()).toEqual([]);
  });

  it('reports the retained checkout even when the caller stopped waiting for tool output', async () => {
    commitFixture();
    const controller = new AbortController();
    chat.mockResolvedValueOnce(response({
      role: 'assistant', content: '',
      tool_calls: [call('create_file', { path: filename, content: contents })],
    })).mockImplementation((_messages, _tools, options: ChatOptions) => new Promise((_resolve, reject) => {
      const signal = options.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const operation = makeHandler().executeTool(call('spawn_subagent', task), { abortSignal: controller.signal });
    try {
      await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    } finally {
      controller.abort();
      await operation;
    }

    const [child] = worktrees();
    const notice = `Worktree kept: ${child}`;
    expect.soft(reportSubagentRecovery).toHaveBeenCalledTimes(1);
    expect.soft(reportSubagentRecovery).toHaveBeenCalledWith(notice);
    expect.soft((await operation).error).toContain(notice);
    expect(readFileSync(join(child!, filename), 'utf8')).toBe(contents);
    expect(hashSentinel()).toBe(before);
  });

  it('refuses a child edit that targets the parent by absolute path', async () => {
    commitFixture();
    chat.mockResolvedValueOnce(response({
      role: 'assistant',
      content: '',
      tool_calls: [call('str_replace_editor', {
        path: join(parent, filename),
        old_str: 'original parent sentinel',
        new_str: 'outside the worktree',
      })],
    })).mockResolvedValueOnce(response({ role: 'assistant', content: 'Edit checked.' }));

    await makeHandler().executeTool(call('spawn_subagent', task));

    expect(chat.mock.calls[1]?.[0]).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', content: expect.stringMatching(/outside the subagent worktree/i) }),
    ]));
    expect(hashSentinel()).toBe(before);
  });

  it('cancels the in-flight child request and removes its clean worktree', async () => {
    commitFixture();
    const controller = new AbortController();
    chat.mockImplementation((_messages, _tools, options: ChatOptions) => new Promise((_resolve, reject) => {
      const signal = options.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));

    const handler = makeHandler();
    const operation = handler.executeTool(call('spawn_subagent', task), { abortSignal: controller.signal });
    try {
      await vi.waitFor(() => expect(chat).toHaveBeenCalledOnce(), { timeout: 10_000 });
      expect(worktrees()).toHaveLength(1);
    } finally {
      controller.abort();
      await operation;
    }

    expect(await operation).toMatchObject({ success: false, error: 'Subagent execution cancelled.' });
    expect(chat.mock.calls[0]?.[2].signal.aborted).toBe(true);
    expect(worktrees()).toEqual([]);
    expect(hashSentinel()).toBe(before);
  });
});
