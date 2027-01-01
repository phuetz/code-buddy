import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SubagentConfig, SubagentResult, SubagentToolExecutor } from '../../agent/subagents.js';
import type { CodeBuddyClient, CodeBuddyTool } from '../../codebuddy/client.js';
import { removeWorktreeSafely } from '../../git/safe-worktree-removal.js';
import { exactPath, restrictionPath } from '../../security/path-comparison.js';
import { canonicalViaExistingAncestor } from '../../security/protected-project-paths.js';
import { getErrorMessage, type ToolResult } from '../../types/index.js';
import { getCodeBuddyPath } from '../../utils/codebuddy-home.js';
import { withGitSafety } from '../../utils/git-safety.js';
import { getShutdownManager } from '../../utils/graceful-shutdown.js';
import { logger } from '../../utils/logger.js';
import type { IToolExecutionContext } from './types.js';

export type SubagentClient = Pick<CodeBuddyClient, 'chat' | 'getCurrentModel'>;
export type SubagentRecoveryReporter = (message: string) => void | Promise<void>;

interface SubagentIsolationRuntime {
  client: SubagentClient;
  openWorkspace(cwd: string, worktreeRoot?: string): { tools: CodeBuddyTool[]; executeTool: SubagentToolExecutor };
  reportRecovery?: SubagentRecoveryReporter;
  isCostLimitReached?: () => boolean;
}

const runtimes = new WeakMap<IToolExecutionContext, SubagentIsolationRuntime>();

export function attachSubagentIsolationRuntime(
  context: IToolExecutionContext,
  runtime: SubagentIsolationRuntime,
): void {
  runtimes.set(context, runtime);
}

function isTaskObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[], signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const command = execFileAsync('git', withGitSafety(args, cwd), {
    cwd, signal, encoding: 'utf8', timeout: 20_000,
  });
  // Aborting rejects the promise before Git has finished unwinding its checkout.
  const closed = new Promise<void>(resolve => command.child.once('close', resolve));
  try {
    return (await command).stdout;
  } finally {
    await closed;
  }
}

interface IsolatedWorktree {
  repoRoot: string;
  root: string;
  cwd: string;
}

interface TaskToRun {
  id: string;
  config: SubagentConfig;
  task: string;
  context?: string;
  isolated: boolean;
}

async function locateWorktree(cwd: string, signal: AbortSignal): Promise<IsolatedWorktree> {
  const repoRoot = await realpath((await runGit(cwd, ['rev-parse', '--show-toplevel'], signal)).replace(/\r?\n$/, ''));
  const workspace = await realpath(cwd);
  const profile = canonicalViaExistingAncestor(getCodeBuddyPath());
  const worktrees = profile && path.join(profile, 'worktrees');
  if (!worktrees || restrictionPath(worktrees).inside(repoRoot) ||
      !exactPath(canonicalViaExistingAncestor(worktrees) ?? '').same(worktrees)) {
    throw new Error('Code Buddy worktree storage must be outside the parent checkout without symlink redirection');
  }
  if (!exactPath(workspace).inside(repoRoot)) throw new Error('The active directory is outside the Git checkout');
  const root = path.join(worktrees, `subagent-${randomUUID()}`);
  return { repoRoot, root, cwd: path.join(root, path.relative(repoRoot, workspace)) };
}

/** Only this path handles isolation requests. A batch starts after all Git checkouts succeed. */
export async function runRequestedSubagentIsolation(
  input: Record<string, unknown>,
  parallel: boolean,
  context?: IToolExecutionContext,
): Promise<ToolResult | undefined> {
  const batch = Array.isArray(input.tasks) ? input.tasks as unknown[] : [];
  const requestedInBatch = batch.some(task => isTaskObject(task) && task.isolation !== undefined);
  if (input.isolation === undefined && !requestedInBatch) return undefined;

  const runtime = context && runtimes.get(context);
  if (!runtime || !context) {
    return { success: false, error: 'Worktree isolation is unavailable for this tool. Subagent launch refused.' };
  }
  if ((input.isolation !== undefined && input.isolation !== 'worktree') || (!parallel && requestedInBatch)) {
    return { success: false, error: 'Invalid worktree isolation request. Subagent launch refused.' };
  }

  const { PREDEFINED_SUBAGENTS, Subagent } = await import('../../agent/subagents.js');
  const tasks: TaskToRun[] = [];
  for (const raw of parallel ? batch : [input]) {
    if (!isTaskObject(raw) || (raw.isolation !== undefined && raw.isolation !== 'worktree') ||
        typeof raw.task !== 'string' || !raw.task.trim()) {
      return { success: false, error: 'Invalid subagent task or isolation. Subagent launch refused.' };
    }
    const type = typeof raw.type === 'string' ? raw.type : 'explorer';
    const config = Object.hasOwn(PREDEFINED_SUBAGENTS, type) ? PREDEFINED_SUBAGENTS[type] : undefined;
    if (!config) return { success: false, error: `Unknown subagent type: ${type}. Subagent launch refused.` };
    tasks.push({
      id: typeof raw.id === 'string' ? raw.id : `task-${tasks.length}`,
      config: { ...config, model: runtime.client.getCurrentModel() },
      task: raw.task,
      context: typeof raw.context === 'string' ? raw.context : undefined,
      isolated: input.isolation === 'worktree' || raw.isolation === 'worktree',
    });
  }
  if (!tasks.length) return { success: false, error: 'No tasks provided for parallel execution.' };

  const controller = new AbortController();
  const signal = context.abortSignal ? AbortSignal.any([controller.signal, context.abortSignal]) : controller.signal;
  const worktrees = new Map<number, IsolatedWorktree>();
  const shutdown = getShutdownManager();
  const shutdownName = `subagents-${randomUUID()}`;
  const run = async (): Promise<ToolResult> => {
    let result: ToolResult;
    let prepared = false;
    try {
      for (const [index, task] of tasks.entries()) {
        signal.throwIfAborted();
        if (!task.isolated) continue;
        const worktree = await locateWorktree(context.cwd, signal);
        worktrees.set(index, worktree);
        await runGit(worktree.repoRoot, ['worktree', 'add', '--detach', '--', worktree.root, 'HEAD'], signal);
        if (!exactPath(await realpath(worktree.cwd)).inside(worktree.root) || !(await stat(worktree.cwd)).isDirectory()) {
          throw new Error('The active directory is unavailable inside the new worktree');
        }
      }
      prepared = true;

      const results: SubagentResult[] = [];
      const runTask = async (task: TaskToRun, index: number): Promise<SubagentResult> => {
        const worktree = worktrees.get(index);
        const cwd = worktree?.cwd ?? context.cwd;
        const workspace = runtime.openWorkspace(cwd, worktree?.root);
        const tools = workspace.tools.filter(({ function: { name } }) =>
          task.config.tools?.includes(name) && !task.config.disallowedTools?.includes(name));
        const shellUnavailable = task.config.tools?.includes('bash') && !tools.some(tool => tool.function.name === 'bash');
        const shellNotice = 'The bash tool is unavailable for this delegation.';
        if (shellUnavailable && task.config.name === 'test-runner') {
          const error = `The test-runner needs bash to run tests. ${shellNotice}`;
          return { success: false, error, output: '', toolsUsed: [], rounds: 0, duration: 0 };
        }
        const config = shellUnavailable
          ? { ...task.config, systemPrompt: `${task.config.systemPrompt}\n${shellNotice} Report the limits of your inspection.` }
          : task.config;
        const executeTool: SubagentToolExecutor = async (call, extra) => {
          signal.throwIfAborted();
          if (!tools.some(tool => tool.function.name === call.function.name)) {
            return { success: false, error: `Tool "${call.function.name}" is not allowed in this subagent.` };
          }
          return workspace.executeTool(call, { ...extra, abortSignal: signal });
        };
        const outcome = await new Subagent(runtime.client, config).run(task.task, task.context, tools, executeTool, {
          signal, workspaceRoot: worktree?.root ?? cwd,
        });
        if (shellUnavailable) {
          if (outcome.success) outcome.output = `${shellNotice}\n${outcome.output}`;
          else outcome.error = [outcome.error || outcome.output, shellNotice].join('\n');
        }
        return outcome;
      };
      for (let start = 0; start < tasks.length; start += 10) {
        signal.throwIfAborted();
        const batchResults = await Promise.allSettled(tasks.slice(start, start + 10)
          .map((task, index) => runTask(task, start + index)));
        for (const entry of batchResults) {
          if (entry.status === 'rejected') throw entry.reason;
          results.push(entry.value);
        }
      }
      signal.throwIfAborted();
      const completed = results.filter(entry => entry.success).length;
      const details = results.map((entry, index) => {
        const message = entry.success ? entry.output : (entry.error || entry.output || 'Subagent failed.');
        return parallel ? `[${tasks[index]?.id}] ${message}` : message;
      });
      if (parallel) details.unshift(`Parallel execution: ${completed}/${tasks.length} succeeded`);
      result = completed === tasks.length
        ? { success: true, output: details.join('\n\n') }
        : { success: false, error: details.join('\n\n') };
    } catch (error) {
      result = {
        success: false,
        error: signal.aborted
          ? 'Subagent execution cancelled.'
          : prepared
            ? `Subagent execution failed: ${getErrorMessage(error)}`
            : `Worktree isolation failed. Subagent launch refused: ${getErrorMessage(error)}`,
      };
    }

    const retained: string[] = [];
    for (const [index, worktree] of worktrees) {
      if (!existsSync(worktree.root)) continue;
      try {
        removeWorktreeSafely(worktree.repoRoot, worktree.root);
      } catch (error) {
        logger.info('Subagent worktree kept', { path: worktree.root, reason: getErrorMessage(error) });
        const label = parallel ? `[${tasks[index]?.id}] ` : '';
        retained.push(`${label}Worktree kept: ${worktree.root}`);
      }
    }
    if (retained.length) {
      const notice = retained.join('\n');
      if (result.success) result.output = [result.output, notice].filter(Boolean).join('\n');
      else result.error = [result.error, notice].filter(Boolean).join('\n');
      // Cancellation or the session budget can end the turn before it renders this result.
      const costLimitReached = runtime.isCostLimitReached?.() === true;
      if (signal.aborted || costLimitReached) {
        try {
          await runtime.reportRecovery?.(costLimitReached
            ? result.error ?? `Session cost limit reached.\n${notice}`
            : notice);
        } catch (error) {
          logger.warn('Failed to show retained subagent worktrees', { error: getErrorMessage(error) });
        }
      }
    }
    return result;
  };
  const operation = run();
  shutdown.registerHandler({
    name: shutdownName,
    priority: 200,
    handler: async () => {
      controller.abort();
      await operation;
    },
  });
  try {
    return await operation;
  } finally {
    if (!shutdown.isInShutdown()) shutdown.unregisterHandler(shutdownName);
  }
}
