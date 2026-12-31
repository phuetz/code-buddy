import { mkdtemp, mkdir, writeFile, utimes, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { injectInitialContext, type InitialContextDeps } from '../../../src/agent/execution/context-pipeline.js';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';

describe('handoff continuity', () => {
  it('injects a recent handoff, but not one older than 24 hours', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'handoff-context-'));
    try {
      await mkdir(path.join(cwd, '.codebuddy'));
      const file = path.join(cwd, '.codebuddy', 'HANDOFF.md');
      await writeFile(file, 'Goal: remember the blue lamp');
      const deps: InitialContextDeps = { message: 'continue', cwd, ctxLevel: { workspace: false, lessons: false, knowledgeGraph: false, decisionMemory: false, icmMemory: false, codeGraph: false, docs: false, todo: false }, loadWorkspaceContext: async () => '', decisionContextProvider: null, icmBridgeProvider: null, codeGraphContextProvider: null };
      const recent: CodeBuddyMessage[] = [];
      await injectInitialContext(recent, deps);
      expect(JSON.stringify(recent)).toContain('Goal: remember the blue lamp');
      const second: CodeBuddyMessage[] = [];
      await injectInitialContext(second, { ...deps, includeSessionHandoff: false } as InitialContextDeps);
      expect(JSON.stringify(second)).not.toContain('Goal: remember the blue lamp');
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await utimes(file, old, old);
      const stale: CodeBuddyMessage[] = [];
      await injectInitialContext(stale, deps);
      expect(JSON.stringify(stale)).not.toContain('Goal: remember the blue lamp');
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
});
