import { trackedSecretShellRefusal } from '../security/tracked-secret-shell.js';
import { spawnSync } from 'node:child_process';
import { getShellConfiguration } from '../utils/shell-configuration.js';
import type { ToolResult } from '../types/index.js';

/** The user has approved the handoff. Block Ink while the child owns the TTY. */
export async function runInteractiveShell(
  initialCommand?: string,
  stdin: Pick<NodeJS.ReadStream, 'isTTY' | 'isRaw' | 'isPaused' | 'pause' | 'resume' | 'setRawMode'> = process.stdin,
  stdout: Pick<NodeJS.WriteStream, 'isTTY'> = process.stdout,
): Promise<ToolResult> {
  if (!stdin.isTTY || !stdout.isTTY) {
    return { success: false, error: 'Interactive shell requires a terminal.' };
  }
  const refusal = await trackedSecretShellRefusal(process.cwd());
  if (refusal) return { success: false, error: refusal };
  const wasRaw = stdin.isRaw;
  const wasPaused = stdin.isPaused();
  const shell = getShellConfiguration();
  const args = shell.shell === 'bash'
    ? (initialCommand ? ['-c', `${initialCommand}\nexec bash --noprofile --norc -i`] : ['--noprofile', '--norc', '-i'])
    : ['-NoProfile', '-NoExit', ...(initialCommand ? ['-Command', initialCommand] : [])];
  try {
    stdin.pause();
    if (wasRaw) stdin.setRawMode(false);
    const result = spawnSync(shell.executable, args, { stdio: 'inherit', cwd: process.cwd() });
    if (result.error) return { success: false, error: result.error.message };
    if (result.status !== 0) return { success: false, error: `Interactive shell exited: ${result.status ?? result.signal}` };
    return { success: true, output: 'Interactive shell closed. Control returned to Code Buddy.' };
  } finally {
    if (wasRaw) stdin.setRawMode(true);
    if (!wasPaused) stdin.resume();
  }
}
