import { join } from 'node:path';
import { getCodeBuddyHome } from './codebuddy-home.js';

/** The same diagnostic destination used by the logger and user-facing errors. */
export function getDiagnosticLogPath(env: NodeJS.ProcessEnv = process.env, homeDir?: string): string | undefined {
  if (env.LOG_FILE !== undefined) return env.LOG_FILE || undefined;
  const profile = homeDir === undefined ? getCodeBuddyHome(env, { legacyAlias: false }) : join(homeDir, '.codebuddy');
  return join(profile, 'logs', 'codebuddy.log');
}
