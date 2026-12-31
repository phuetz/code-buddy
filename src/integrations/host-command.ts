import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertHostLaunch } from '../security/imported-skill-host.js';

const runShell = promisify(exec);
const runFile = promisify(execFile);

/** Shared by the historical stdio servers, including every Git resource read. */
export async function integrationCommand(command: string, options: { cwd: string; timeout?: number }) {
  assertHostLaunch();
  return runShell(command, options);
}

export async function integrationSearch(pattern: string, path: string, filesOnly: boolean, include?: string) {
  assertHostLaunch();
  const args = ['-r', filesOnly ? '-l' : '-n'];
  if (include) args.push('--include=' + include);
  // grep may report partial matches even on a non-zero exit.
  const { stdout } = await runFile('grep', [...args, '--', pattern, path])
    .catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }));
  const lines = stdout.trim().split('\n').filter(Boolean);
  return filesOnly ? lines : lines.slice(0, 100);
}
