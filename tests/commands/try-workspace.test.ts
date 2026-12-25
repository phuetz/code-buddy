import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { getTrustFolderManager } from '../../src/security/trust-folders.js';
import { getWorkspaceRoot } from '../../src/sandbox/os-sandbox.js';
import { runTryDemo } from '../../src/commands/try.js';

const state = vi.hoisted(() => ({ inspect: async (): Promise<void> => {}, fail: false }));
vi.mock('../../src/agent/codebuddy-agent.js', () => ({
  CodeBuddyAgent: class {
    constructor() { if (state.fail) throw new Error('constructor failed'); }
    async processUserMessage() { await state.inspect(); return []; }
    dispose() {}
  },
}));
vi.mock('../../src/utils/confirmation-service.js', () => ({
  ConfirmationService: { getInstance: () => ({ getSessionFlags: () => ({}), setSessionFlag: () => {} }) },
}));
vi.mock('../../src/security/permission-modes.js', () => ({
  getPermissionModeManager: () => ({ getMode: () => 'default', setMode: () => {} }),
}));

describe('répertoire de la démo réelle', () => {
  it.each([false, true])('isole le cwd et la racine Git puis restaure le contexte (échec=%s)', async fail => {
    const previous = process.cwd();
    const ceiling = process.env.GIT_CEILING_DIRECTORIES;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'try-workspace-'));
    const caller = path.join(root, 'caller');
    const workspace = path.join(root, 'demo');
    await fs.mkdir(caller); await fs.mkdir(workspace);
    execFileSync('git', ['init', '-q', root]);
    const trust = getTrustFolderManager();
    const enforcement = trust.isEnforcementEnabled();
    trust.setEnforcement(true);
    process.chdir(caller);
    state.fail = fail;
    let observed: { cwd: string; trusted: boolean; gitRoot: string } | undefined;
    state.inspect = async () => {
      observed = { cwd: process.cwd(), trusted: trust.isTrusted(path.join(workspace, 'fizzbuzz.js')), gitRoot: await getWorkspaceRoot(workspace) };
    };
    try {
      const code = await runTryDemo({
        resolveProvider: async () => ({ kind: 'ollama', label: 'test', apiKey: 'local', baseURL: 'http://127.0.0.1:1/v1', model: 'qwen3:4b-instruct' }),
        createWorkspace: async () => workspace,
        verify: async () => ({ success: true, output: 'verified' }),
        stdout() {}, stderr() {},
      });
      expect(code).toBe(fail ? 1 : 0);
      if (!fail) expect(observed).toEqual({ cwd: workspace, trusted: true, gitRoot: workspace });
      expect(process.cwd()).toBe(caller);
      expect(process.env.GIT_CEILING_DIRECTORIES).toBe(ceiling);
      expect(trust.isTrusted(path.join(workspace, 'fizzbuzz.js'))).toBe(false);
    } finally {
      process.chdir(previous);
      trust.setEnforcement(enforcement);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
