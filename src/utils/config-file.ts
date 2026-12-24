import { lstatSync } from 'node:fs';

/** A dangling link also produces ENOENT when read, but its directory entry is present. */
export function isMissingConfigFile(file: string, error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') {
    return false;
  }
  try {
    return lstatSync(file, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}
