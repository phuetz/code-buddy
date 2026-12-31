/** Durable conversation pointers for /new. Previous sessions remain readable. */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomicSync } from '../utils/atomic-write.js';

function pointerPath(key: string): string {
  return path.join(os.homedir(), '.codebuddy', 'channel-sessions', `${createHash('sha256').update(key).digest('hex')}.json`);
}

export function channelSessionKey(key: string): string {
  const file = pointerPath(key);
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof value === 'string' && value.startsWith(`${key}:new:`)) return value;
    throw new Error('Invalid channel session pointer');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return key;
    throw error;
  }
}

export function rotateChannelSession(key: string): string {
  const next = `${key}:new:${randomUUID()}`;
  const file = pointerPath(key);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomicSync(file, JSON.stringify(next), { mode: 0o600 });
  return next;
}
