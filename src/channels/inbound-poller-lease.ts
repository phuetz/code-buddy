import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ensurePrivateOutputDirectory } from '../security/private-output.js';
import { isSecretBoundaryEnabled } from '../security/runtime-secrets.js';

/** Cross-process ownership for an opted-in bot token; the token never hits disk. */
export function acquireInboundPollerLease(type: string, token: string): () => void {
  const root = path.join(process.env.HOME || process.env.USERPROFILE || '', '.codebuddy', 'inbound-pollers');
  if (isSecretBoundaryEnabled()) ensurePrivateOutputDirectory(root);
  else fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(`${type}\0${token}`).digest('hex');
  const file = path.join(root, `${key}.lock`);
  let fd: number;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Inbound poller lease is not a regular file');
    const owner = Number(fs.readFileSync(file, 'utf8'));
    if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error('Invalid inbound poller lease; operator inspection required');
    try { process.kill(owner, 0); }
    catch (failure) {
      if ((failure as NodeJS.ErrnoException).code !== 'ESRCH') throw failure;
      // Reclaim only the stale inode observed above, never a replacement owner.
      const current = fs.lstatSync(file);
      if (current.ino !== stat.ino || current.dev !== stat.dev) throw new Error('Inbound poller lease changed');
      fs.unlinkSync(file);
      return acquireInboundPollerLease(type, token);
    }
    throw new Error('Inbound bot token already has an active poller');
  }
  const owned = fs.fstatSync(fd);
  try { fs.writeFileSync(fd, String(process.pid)); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  return () => {
    const current = fs.lstatSync(file, { throwIfNoEntry: false });
    if (current?.ino === owned.ino && current.dev === owned.dev) fs.unlinkSync(file);
  };
}
