/**
 * What a video source is: a file of this machine, a direct address, or a
 * YouTube video. Decided here, once: the words, the pictures and the cloud
 * receive the decision and never look at the text again.
 *
 * @module tools/video/video-source
 */

import { existsSync as realExistsSync } from 'fs';
import { isAbsolute, resolve as resolvePath } from 'path';
import { fileURLToPath } from 'node:url';
import { getWorkspaceIsolation, resolveSessionPath, scopedSessionDirectory } from '../../workspace/workspace-isolation.js';
import { canonicalViaExistingAncestor } from '../../security/protected-project-paths.js';
import { extractYoutubeVideoId, isYoutubeAddress, isYoutubeUrl } from './youtube-captions.js';

export interface VideoSource {
  kind: 'file' | 'url' | 'youtube';
  /** Absolute path of the file, or the address. */
  location: string;
}

export interface VideoSourceDeps {
  existsSync?: (file: string) => boolean;
  /** Base of a relative path outside any session (default `process.cwd()`). */
  cwd?: string;
}

/** A text written as a path. It may hold a full address, never a bare `youtu.be/…`. */
const WRITTEN_AS_PATH = /^(?:[\\/]|\.{1,2}[\\/]|~[\\/]|[a-z]:[\\/])/i;

/**
 * Why this file may not be opened, or null. The rule of `view_file`, with one
 * difference: in the host project the user may name a film kept elsewhere. A
 * link of the project that leads out of it, a protected path and a secret are
 * refused everywhere. A limited session is stricter: `resolveSessionPath`.
 */
export function videoFileRefusal(file: string): string | null {
  const isolation = getWorkspaceIsolation();
  const direct = isolation.validatePath(file, 'understand_video', 'read');
  if (direct.valid) return null;
  if (direct.reason !== 'outside_workspace') return direct.error ?? 'Path refused';
  // Outside the project the links were not followed: the target may be protected.
  const target = isolation.validatePath(canonicalViaExistingAncestor(file) ?? file, 'understand_video', 'read');
  return target.valid || target.reason === 'outside_workspace' ? null : target.error ?? 'Path refused';
}

/**
 * A YouTube link may come without its scheme or inside a pasted sentence: the
 * clean address is rebuilt. A file that exists wins over a link of the same
 * name. Throws when the file may not be read.
 */
export function resolveVideoSource(text: string, deps: VideoSourceDeps = {}): VideoSource {
  const source = text.trim();
  const file = (name: string): VideoSource => {
    const location = scopedSessionDirectory() ? resolveSessionPath(name, 'understand_video') : absolute(name);
    const refusal = videoFileRefusal(location);
    if (refusal) throw new Error(refusal);
    return { kind: 'file', location };
  };
  const absolute = (name: string): string =>
    isAbsolute(name) ? name : resolvePath(scopedSessionDirectory() ?? deps.cwd ?? process.cwd(), name);

  if (/^file:/i.test(source)) return file(fileURLToPath(source));
  const isAddress = /^https?:\/\//i.test(source);
  if (isAddress && isYoutubeAddress(source)) return { kind: 'youtube', location: source };
  if (!isAddress) {
    if ((deps.existsSync ?? realExistsSync)(absolute(source))) return file(source);
    if (WRITTEN_AS_PATH.test(source) && !/https?:\/\//i.test(source)) return file(source);
  }
  if (isYoutubeUrl(source)) {
    return { kind: 'youtube', location: `https://www.youtube.com/watch?v=${extractYoutubeVideoId(source)}` };
  }
  return isAddress ? { kind: 'url', location: source } : file(source);
}
