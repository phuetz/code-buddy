import { homedir } from 'node:os';
import { join } from 'node:path';

/** The same diagnostic destination used by the logger and user-facing errors. */
export function getDiagnosticLogPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.LOG_FILE !== undefined) return env.LOG_FILE || undefined;
  return join(homedir(), '.codebuddy', 'logs', 'codebuddy.log');
}
