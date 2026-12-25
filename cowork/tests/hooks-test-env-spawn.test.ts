import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ env: undefined as NodeJS.ProcessEnv | undefined }));

vi.mock('child_process', () => ({
  spawn: (_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
    calls.env = options.env;
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  },
}));

import { HooksBridge } from '../src/main/hooks/hooks-bridge';

let workspace: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  calls.env = undefined;
  if (workspace) rmSync(workspace, { recursive: true, force: true });
});

describe('hook environment at the process boundary', () => {
  it('passes the dry-run flag while excluding inherited credentials', async () => {
    vi.stubEnv('FIXTURE_HOOK_SECRET', 'fixture-only');
    vi.stubEnv('OPENAI_API_KEY', 'fixture-only');
    workspace = mkdtempSync(join(tmpdir(), 'hook-spawn-env-'));
    const bridge = new HooksBridge();
    bridge.setWorkspace(workspace);

    expect((await bridge.test({ type: 'command', command: 'node probe.js' })).success).toBe(true);
    expect(calls.env?.CODEBUDDY_HOOK_DRY_RUN).toBe('1');
    expect(calls.env).not.toHaveProperty('FIXTURE_HOOK_SECRET');
    expect(calls.env).not.toHaveProperty('OPENAI_API_KEY');
  });
});
