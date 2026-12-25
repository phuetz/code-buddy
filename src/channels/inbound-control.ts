import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomicSync } from '../utils/atomic-write.js';
import { writePrivateOutput } from '../security/private-output.js';
import { isSecretBoundaryEnabled } from '../security/runtime-secrets.js';
import { createHash, randomUUID } from 'node:crypto';

export class InboundTurnCancelled extends Error {
  constructor() {
    super('Inbound conversation generation cancelled');
    this.name = 'InboundTurnCancelled';
  }
}

export interface InboundGeneration {
  readonly sessionKey: string;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

interface GenerationState {
  controller: AbortController;
  sessionKey: string;
}

/** Local control plane. No disk, timer, or singleton created on the legacy path. */
export class InboundControlRegistry {
  constructor(private readonly storePath?: string) {}

  private readonly states = new Map<string, GenerationState>();

  capture(scope: string, originalSessionKey: string): InboundGeneration {
    let state = this.states.get(scope);
    if (!state) {
      if (this.states.size >= 2048) throw new Error('Inbound conversation limit reached');
      state = {
        controller: new AbortController(),
        sessionKey: this.restoredSessionKey(scope, originalSessionKey),
      };
      this.states.set(scope, state);
    }
    const captured = state;
    return {
      sessionKey: captured.sessionKey,
      signal: captured.controller.signal,
      assertCurrent: () => captured.controller.signal.throwIfAborted(),
    };
  }

  interrupt(scope: string, replaceSession = false): string | undefined {
    const state = this.states.get(scope);
    if (!state) return undefined;
    const sessionKey = replaceSession ? `${state.sessionKey.split(':new:')[0]}:new:${randomUUID()}` : state.sessionKey;
    if (replaceSession && this.storePath) {
      // Commit /new before acknowledging it or cancelling the old generation.
      const records = this.readRecords();
      records[this.scopeHash(scope)] = sessionKey;
      const data = JSON.stringify(records);
      if (isSecretBoundaryEnabled()) writePrivateOutput(this.storePath, data);
      else {
        fs.mkdirSync(path.dirname(this.storePath), { recursive: true, mode: 0o700 });
        writeJsonAtomicSync(this.storePath, records, { mode: 0o600 });
      }
    }
    // Replace BEFORE firing listeners, so reentrant work cannot join the old generation.
    this.states.set(scope, {
      controller: new AbortController(),
      sessionKey,
    });
    state.controller.abort(new InboundTurnCancelled());
    return state.sessionKey;
  }

  private scopeHash(scope: string): string {
    return createHash('sha256').update(scope).digest('hex');
  }

  private readRecords(): Record<string, string> {
    if (!this.storePath) return {};
    try {
      const records: unknown = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      if (!records || typeof records !== 'object' || Array.isArray(records)
        || Object.values(records).some(value => typeof value !== 'string')) throw new Error('Invalid inbound session registry');
      return records as Record<string, string>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error; // Never silently reopen a pre-/new history on corruption.
    }
  }

  private restoredSessionKey(scope: string, original: string): string {
    return this.readRecords()[this.scopeHash(scope)] ?? `${original}:inbound:${this.scopeHash(scope)}`;
  }

  invalidate(scope: string, generation: InboundGeneration): void {
    if (this.states.get(scope)?.controller.signal === generation.signal) this.interrupt(scope);
  }

  clear(): void {
    for (const state of this.states.values()) state.controller.abort(new InboundTurnCancelled());
    this.states.clear();
  }
}
