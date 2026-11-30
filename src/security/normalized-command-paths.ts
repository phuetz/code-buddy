import path from 'node:path';

/** Extra spellings for static matching; runtime expansion still needs OS isolation. */
export function normalizeCommandPaths(command: string): string {
  return command.replace(/\/[^\s"'`;&|<>()]*/g, (part) => path.posix.normalize(part));
}
