import { mkdirSync, rmdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** Local cross-process exclusion. Busy/crashed locks fail closed; never steal them. */
export function withFileLockSync<T>(
  file: string,
  update: () => T,
  message = 'Store unavailable'
): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch {
    throw new Error(message);
  }
  try {
    return update();
  } finally {
    rmdirSync(lock);
  }
}
