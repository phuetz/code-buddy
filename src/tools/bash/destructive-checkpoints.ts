import path from 'node:path';
import { parseBashCommand } from '../../security/bash-parser.js';
import { getCheckpointManager } from '../../checkpoints/checkpoint-manager.js';
import { auditLogger } from '../../security/audit-logger.js';
import { logger } from '../../utils/logger.js';

/** Best-effort snapshots of literal targets, using the executor's effective cwd. */
export function checkpointDestructiveTargets(command: string, cwd: string): void {
  const destructive = new Set(['rm', 'mv', 'cp', 'truncate']);
  try {
    const parsed = parseBashCommand(command);
    if (!parsed.commands.some(cmd => destructive.has(cmd.command))) return;
    // A shell changes directories and expands variables at runtime. Do not
    // record a misleading snapshot under the initial cwd in those cases.
    if (parsed.commands.some(cmd => ['cd', 'pushd', 'popd'].includes(cmd.command) || cmd.isSubshell)
      || /[$`*?{}~]/.test(command)) {
      logger.warn('Shell checkpoint unavailable for dynamic targets or directory changes');
      return;
    }
    const manager = getCheckpointManager();
    const seen = new Set<string>();
    for (const cmd of parsed.commands) {
      if (!destructive.has(cmd.command)) continue;
      for (const fileArg of cmd.args.filter(arg => !arg.startsWith('-'))) {
        const resolved = path.resolve(cwd, fileArg);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        try {
          manager.checkpointBeforeEdit(resolved);
          auditLogger.logFileOperation({
            action: 'file_edit', target: resolved, decision: 'allow',
            source: 'bash-checkpoint', details: `Pre-checkpoint before ${cmd.command}`,
          });
        } catch {
          // Unreadable/non-file targets remain outside best-effort coverage.
        }
      }
    }
  } catch {
    // Parsing failed; never claim a reliable snapshot for this command.
    logger.warn('Shell checkpoint unavailable: command parsing failed');
  }
}
