/**
 * Destination check shared by the App Studio template and the preview.
 *
 * The preview (dev server, files, commands) accepts a project directory only
 * when `assertTrustedRoot` places it under a trusted workspace. The template
 * must refuse, before any write, every destination that the preview would
 * later refuse: a relative path (it would resolve against the install folder),
 * a parent outside the trusted roots, a `..` segment, a symbolic link at the
 * target, or a folder that already holds files.
 *
 * @module main/studio/studio-destination
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { assertTrustedRoot } from './studio-versions-service.js';

export type StudioDestinationErrorCode =
  | 'destination_required'
  | 'destination_not_absolute'
  | 'destination_traversal'
  | 'destination_untrusted'
  | 'destination_symlink'
  | 'destination_not_empty'
  | 'destination_not_directory'
  | 'trusted_roots_unavailable';

export class StudioDestinationError extends Error {
  constructor(
    readonly code: StudioDestinationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StudioDestinationError';
  }
}

export interface StudioDestination {
  /** Physical parent directory, inside a trusted workspace. */
  parentDir: string;
  /** Final folder name created by the template. */
  name: string;
  /** Physical project directory, `join(parentDir, name)`. */
  projectDir: string;
}

function hasTraversalSegment(value: string): boolean {
  return value.split(/[\\/]+/).includes('..');
}

/**
 * Resolve and check a template destination. Throws `StudioDestinationError`
 * and never touches the disk beyond `realpath`/`lstat`/`readdir`.
 */
export async function resolveStudioDestination(
  targetDir: unknown,
  trustedRoots: (() => string[]) | undefined,
): Promise<StudioDestination> {
  if (!trustedRoots) {
    throw new StudioDestinationError(
      'trusted_roots_unavailable',
      'No trusted workspace is configured for App Studio.',
    );
  }
  if (typeof targetDir !== 'string' || !targetDir.trim() || targetDir.includes('\0')) {
    throw new StudioDestinationError('destination_required', 'Choose a destination folder.');
  }
  const raw = targetDir.trim();
  if (!path.isAbsolute(raw)) {
    throw new StudioDestinationError(
      'destination_not_absolute',
      'Choose a workspace folder first: the destination must be an absolute path.',
    );
  }
  if (hasTraversalSegment(raw)) {
    throw new StudioDestinationError('destination_traversal', 'The destination cannot contain "..".');
  }
  const normalized = path.resolve(raw);
  const name = path.basename(normalized);
  if (!name || normalized === path.dirname(normalized)) {
    throw new StudioDestinationError('destination_required', 'Choose a destination folder.');
  }

  let parentDir: string;
  try {
    parentDir = await assertTrustedRoot(path.dirname(normalized), trustedRoots);
  } catch {
    throw new StudioDestinationError(
      'destination_untrusted',
      'The destination must be inside a trusted workspace folder.',
    );
  }

  const projectDir = path.join(parentDir, name);
  let stat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
  try {
    stat = await fs.lstat(projectDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (stat) {
    if (stat.isSymbolicLink()) {
      throw new StudioDestinationError('destination_symlink', 'The destination cannot be a symbolic link.');
    }
    if (!stat.isDirectory()) {
      throw new StudioDestinationError('destination_not_directory', 'The destination already exists as a file.');
    }
    if ((await fs.readdir(projectDir)).length > 0) {
      throw new StudioDestinationError('destination_not_empty', 'The destination folder is not empty.');
    }
  }
  return { parentDir, name, projectDir };
}
