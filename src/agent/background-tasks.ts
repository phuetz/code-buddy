import { hostCommandRefusalSync } from '../security/host-command-sync.js';
/**
 * Background Task Manager
 *
 * Launches and manages background shell commands, capturing output
 * and providing status tracking.
 */

import { spawn, spawnSync, ChildProcess } from 'child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { logger } from '../utils/logger.js';

export interface BackgroundTask {
  id: string;
  command: string;
  startTime: number;
  status: 'running' | 'completed' | 'failed';
  output: string;
  exitCode?: number;
}

const MAX_OUTPUT_BYTES = 1024 * 1024; // 1MB

const POWERSHELL_STOP_TREE_SCRIPT = `
$ErrorActionPreference = 'Stop'
$rootPid = [int]$env:CODEBUDDY_TREE_PID
$processes = @(Get-Process)
$childrenByParent = @{}
foreach ($process in $processes) {
  try {
    $parent = $process.Parent
  } catch {
    [Console]::Error.WriteLine(('Could not inspect parent for PID ' + $process.Id + ': ' + $_.Exception.Message))
    exit 2
  }
  if ($null -eq $parent) { continue }
  $parentPid = [int]$parent.Id
  if (-not $childrenByParent.ContainsKey($parentPid)) {
    $childrenByParent[$parentPid] = @()
  }
  $childrenByParent[$parentPid] += [int]$process.Id
}
$script:orderedPids = @()
function Add-ProcessTree([int]$processId) {
  if ($childrenByParent.ContainsKey($processId)) {
    foreach ($childPid in $childrenByParent[$processId]) {
      Add-ProcessTree $childPid
    }
  }
  $script:orderedPids += $processId
}
Add-ProcessTree $rootPid
foreach ($processId in $script:orderedPids) {
  Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Milliseconds 50
$alive = @($script:orderedPids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
if ($alive.Count -gt 0) {
  [Console]::Error.WriteLine(('Processes still alive: ' + ($alive -join ', ')))
  exit 1
}
`;

/**
 * BackgroundTaskManager spawns and tracks background shell commands.
 */
export class BackgroundTaskManager {
  private tasks: Map<string, BackgroundTask> = new Map();
  private processes: Map<string, ChildProcess> = new Map();
  private counter = 0;

  /**
   * Launch a command in the background.
   * Returns the task ID.
   */
  launchTask(command: string): string {
    const refusal = hostCommandRefusalSync();
    if (refusal) throw new Error(refusal);
    this.counter++;
    const id = `bg-${this.counter}`;

    const task: BackgroundTask = {
      id,
      command,
      startTime: Date.now(),
      status: 'running',
      output: '',
    };

    this.tasks.set(id, task);

    const isWindows = process.platform === 'win32';
    const shell = isWindows ? (process.env.COMSPEC || 'cmd.exe') : 'bash';
    const shellArgs = isWindows ? ['/d', '/s', '/c', command] : ['-c', command];

    const child = spawn(shell, shellArgs, {
      detached: !isWindows,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.processes.set(id, child);

    const appendOutput = (data: Buffer): void => {
      const t = this.tasks.get(id);
      if (t && t.output.length < MAX_OUTPUT_BYTES) {
        const remaining = MAX_OUTPUT_BYTES - t.output.length;
        t.output += data.toString('utf-8').slice(0, remaining);
      }
    };

    if (child.stdout) {
      child.stdout.on('data', appendOutput);
    }
    if (child.stderr) {
      child.stderr.on('data', appendOutput);
    }

    child.on('close', (code) => {
      const t = this.tasks.get(id);
      if (t) {
        t.exitCode = code ?? 1;
        t.status = code === 0 ? 'completed' : 'failed';
      }
      this.processes.delete(id);
      logger.debug(`[BackgroundTaskManager] Task ${id} finished with code ${code}`);
    });

    child.on('error', (err) => {
      const t = this.tasks.get(id);
      if (t) {
        t.status = 'failed';
        t.output += `\nError: ${err.message}`;
      }
      this.processes.delete(id);
      logger.debug(`[BackgroundTaskManager] Task ${id} error: ${err.message}`);
    });

    logger.debug(`[BackgroundTaskManager] Launched task ${id}: ${command}`);
    return id;
  }

  /**
   * Get the output for a task, optionally filtered by regex.
   */
  getTaskOutput(taskId: string, filter?: RegExp): string {
    const task = this.tasks.get(taskId);
    if (!task) {
      return '';
    }

    if (!filter) {
      return task.output;
    }

    return task.output
      .split('\n')
      .filter((line) => filter.test(line))
      .join('\n');
  }

  /**
   * Get a task by ID.
   */
  getTask(taskId: string): BackgroundTask | undefined {
    const task = this.tasks.get(taskId);
    if (!task) return undefined;
    return { ...task };
  }

  /**
   * List all tasks.
   */
  listTasks(): BackgroundTask[] {
    return Array.from(this.tasks.values()).map((t) => ({ ...t }));
  }

  /**
   * Kill a running task.
   */
  killTask(taskId: string): boolean {
    const child = this.processes.get(taskId);
    if (!child) {
      return false;
    }

    const task = this.tasks.get(taskId);
    const reportFailure = (detail: string): false => {
      const message = `Failed to terminate task ${taskId}: ${detail}`;
      if (task) {
        task.output += `\nError: ${message}`;
      }
      logger.warn(`[BackgroundTaskManager] ${message}`);
      return false;
    };

    try {
      if (!child.pid) {
        return reportFailure('process ID is unavailable');
      }

      if (process.platform === 'win32') {
        const windowsDirectory = process.env.SystemRoot || process.env.WINDIR;
        if (!windowsDirectory) {
          return reportFailure('SystemRoot and WINDIR are unavailable');
        }
        const taskkill = path.join(windowsDirectory, 'System32', 'taskkill.exe');
        const result = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
          encoding: 'utf8',
          timeout: 10_000,
          windowsHide: true,
        });
        if (result.error || result.status !== 0) {
          const taskkillDetail = result.error?.message
            || result.stderr.trim()
            || result.stdout.trim()
            || `taskkill exited with code ${String(result.status)}`;
          const programFiles = process.env.ProgramW6432 || process.env.ProgramFiles;
          const powershell = programFiles
            ? path.join(programFiles, 'PowerShell', '7', 'pwsh.exe')
            : undefined;
          if (!powershell || !existsSync(powershell)) {
            return reportFailure(`${taskkillDetail}; PowerShell 7 fallback is unavailable`);
          }
          const fallback = spawnSync(
            powershell,
            ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', POWERSHELL_STOP_TREE_SCRIPT],
            {
              encoding: 'utf8',
              env: { ...process.env, CODEBUDDY_TREE_PID: String(child.pid) },
              timeout: 10_000,
              windowsHide: true,
            },
          );
          if (fallback.error || fallback.status !== 0) {
            const fallbackDetail = fallback.error?.message
              || fallback.stderr.trim()
              || fallback.stdout.trim()
              || `PowerShell exited with code ${String(fallback.status)}`;
            return reportFailure(`${taskkillDetail}; PowerShell fallback failed: ${fallbackDetail}`);
          }
          const fallbackMessage = `taskkill failed (${taskkillDetail}); PowerShell fallback terminated task ${taskId}`;
          if (task) {
            task.output += `\nWarning: ${fallbackMessage}`;
          }
          logger.warn(`[BackgroundTaskManager] ${fallbackMessage}`);
        }
      } else {
        process.kill(-child.pid, 'SIGTERM');
      }
    } catch (error) {
      if (process.platform === 'win32') {
        return reportFailure(error instanceof Error ? error.message : String(error));
      }
      try {
        if (!child.kill('SIGTERM')) {
          return reportFailure(error instanceof Error ? error.message : String(error));
        }
      } catch (fallbackError) {
        return reportFailure(fallbackError instanceof Error ? fallbackError.message : String(fallbackError));
      }
    }

    if (task) {
      task.status = 'failed';
      task.exitCode = 137;
    }
    this.processes.delete(taskId);
    return true;
  }

  /**
   * Kill all running tasks (for process exit cleanup).
   */
  cleanup(): void {
    const failedTaskIds: string[] = [];
    for (const [id] of this.processes) {
      if (!this.killTask(id)) {
        failedTaskIds.push(id);
      }
    }
    if (failedTaskIds.length > 0) {
      logger.warn(`[BackgroundTaskManager] Failed to clean up tasks: ${failedTaskIds.join(', ')}`);
      return;
    }
    logger.debug('[BackgroundTaskManager] All tasks cleaned up');
  }
}

// Singleton
let instance: BackgroundTaskManager | null = null;

export function getBackgroundTaskManager(): BackgroundTaskManager {
  if (!instance) {
    instance = new BackgroundTaskManager();
  }
  return instance;
}

export function resetBackgroundTaskManager(): void {
  if (instance) {
    instance.cleanup();
  }
  instance = null;
}
