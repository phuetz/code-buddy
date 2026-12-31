import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

/**
 * Copy a state file that cannot be used to `<file>.unreadable-<hash>` before
 * anything writes over it. The name follows the content, so reloading the same
 * damaged file does not pile up copies.
 *
 * @returns the copy path, or `null` when the file could not be preserved: the
 * caller must then leave the original untouched.
 */
export function preserveDamagedFile(filePath: string, contents?: Buffer): string | null {
  try {
    const data = contents ?? readFileSync(filePath);
    const copy = `${filePath}.unreadable-${createHash('sha256').update(data).digest('hex').slice(0, 12)}`;
    try {
      writeFileSync(copy, data, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !readFileSync(copy).equals(data)) return null;
    }
    return copy;
  } catch {
    return null;
  }
}
