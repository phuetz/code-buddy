import { createHash, randomUUID } from 'node:crypto';
import {
  readFileSync,
  openSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  existsSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { BmpIdentity } from './auth.js';
import { withFileLockSync } from '../../utils/file-lock.js';

export interface BmpEvent {
  type: string;
  payload: Record<string, unknown>;
}
export interface BmpMessage {
  hash: string;
  messageId: string;
  responseId: string;
  text: string;
  answer?: string;
  status?: 'completed' | 'cancelled' | 'failed';
  /** Acceptance rank. Absent from messages stored by earlier builds. */
  order?: number;
}
export interface BmpConversation {
  id: string;
  cursor: number;
  events: BmpEvent[];
  messages: Record<string, BmpMessage>;
}
/**
 * Messages in acceptance order. Object keys cannot carry it: integer-like client
 * ids are enumerated numerically. Older messages without a rank come first.
 */
export function messagesInOrder(conversation: BmpConversation): BmpMessage[] {
  return Object.values(conversation.messages).sort((a, b) => (a.order ?? -1) - (b.order ?? -1));
}
interface Account {
  conversations: Record<string, BmpConversation>;
}

/** Locked saves reject stale snapshots. ACL partition includes app/tenant/sub; no client paths. */
export class BmpStore {
  private readonly snapshots = new WeakMap<Account, { path: string; content: string | null }>();
  constructor(private readonly root = join(homedir(), '.codebuddy', 'bmp')) {}
  private path(identity: BmpIdentity): string {
    return join(
      this.root,
      createHash('sha256')
        .update(JSON.stringify([identity.aud, identity.tenantId, identity.sub]))
        .digest('hex') + '.json'
    );
  }
  load(identity: BmpIdentity): Account {
    const path = this.path(identity);
    const content = existsSync(path) ? readFileSync(path, 'utf8') : null;
    const account = content === null ? { conversations: {} } : JSON.parse(content) as Account;
    this.snapshots.set(account, { path, content });
    return account;
  }
  save(identity: BmpIdentity, account: Account): void {
    const path = this.path(identity);
    const snapshot = this.snapshots.get(account);
    withFileLockSync(path, () => {
      const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
      // Locking only the rename would still let a stale reader erase another writer.
      if (!snapshot || snapshot.path !== path || snapshot.content !== current) {
        throw new Error('BMP store changed; reload before saving');
      }
      const content = JSON.stringify(account);
      const temporary = `${path}.${randomUUID()}.tmp`;
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, content);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
      // The file is synced above; Node does not support directory fsync on Windows.
      if (process.platform !== 'win32') {
        const directory = openSync(this.root, 'r');
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      }
      this.snapshots.set(account, { path, content });
    }, 'BMP store unavailable');
  }
  event(conversation: BmpConversation, type: string, payload: Record<string, unknown>): BmpEvent {
    const event = {
      type,
      payload: { ...payload, conversationId: conversation.id, cursor: ++conversation.cursor },
    };
    conversation.events.push(event);
    if (conversation.events.length > 512) conversation.events.shift();
    return event;
  }
}
