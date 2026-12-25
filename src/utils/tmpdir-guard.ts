/**
 * Startup guard for TMPDIR.
 *
 * Commands run by the agent (and the tests they launch) inherit TMPDIR. When it
 * names a directory that does not exist, every `os.tmpdir()` / `mktemp` in
 * those children points at nothing: `mkdtempSync` fails with ENOENT and a model
 * spends minutes diagnosing a test it did not break (relecture indépendante,
 * 17/10/2026: seven minutes of a 30-minute run). The CLI therefore creates the
 * declared directory when it is missing, or unsets TMPDIR when it is unusable,
 * so the system default (`/tmp`) applies. The caller logs the repair.
 */
import { mkdirSync, statSync } from 'fs';

export interface TmpdirRepair {
  action: 'none' | 'created' | 'unset';
  path?: string;
  reason?: string;
}

export function ensureUsableTmpdir(env: NodeJS.ProcessEnv = process.env): TmpdirRepair {
  const tmp = env.TMPDIR?.trim();
  if (!tmp) return { action: 'none' };
  try {
    if (statSync(tmp).isDirectory()) return { action: 'none' };
    delete env.TMPDIR;
    return { action: 'unset', path: tmp, reason: 'not a directory' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      delete env.TMPDIR;
      return { action: 'unset', path: tmp, reason: (error as Error).message };
    }
  }
  try {
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    return { action: 'created', path: tmp };
  } catch (error) {
    delete env.TMPDIR;
    return { action: 'unset', path: tmp, reason: (error as Error).message };
  }
}
