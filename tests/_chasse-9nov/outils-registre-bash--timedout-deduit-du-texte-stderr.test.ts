/**
 * Reproduction (chasse 2026-11-09, zone outils-registre-bash).
 *
 * executeInWorkspaceSandbox derives `timedOut` from the SUBSTRING 'timed out'
 * in the backend's `error` field (src/tools/bash/execution-policy.ts:311 for
 * SSH, :393 for Docker). Outside an expiry both backends put the command's own
 * stderr in `error` (ssh-sandbox.ts:513, docker-sandbox.ts:413). A command that
 * exits 0 with a stderr warning mentioning "timed out" is therefore reported
 * as an expiry, and BashTool turns it into success:false.
 *
 * These tests assert the CORRECT behaviour: timedOut only when the backend's
 * own timer fired.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { EventEmitter } from 'node:events';
import { resetExecPolicy } from '../../src/sandbox/execpolicy.js';
import { clearPermissionsCache } from '../../src/security/declarative-rules.js';
import {
  getPermissionModeManager,
  resetPermissionModeManager,
} from '../../src/security/permission-modes.js';
import { PolicyEngine } from '../../src/security/policy-engine.js';
import * as sshSandboxModule from '../../src/sandbox/ssh-sandbox.js';
import { SshSandbox } from '../../src/sandbox/ssh-sandbox.js';
import * as osSandboxModule from '../../src/sandbox/os-sandbox.js';
import { DockerSandbox } from '../../src/sandbox/docker-sandbox.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { executeInWorkspaceSandbox } from '../../src/tools/bash/execution-policy.js';

const STDOUT = 'artefact construit\n';
const STDERR = 'warning: first request timed out, retried\n';

function createMockProcess(): sshSandboxModule.SshChildProcessLike & EventEmitter {
  const proc = new EventEmitter() as EventEmitter & sshSandboxModule.SshChildProcessLike;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write: vi.fn(), end: vi.fn() };
  proc.pid = 4242;
  proc.kill = vi.fn(() => true);
  return proc;
}

function installSshBackendWithSuccessfulCommand(): void {
  process.env.CODEBUDDY_SANDBOX_BACKEND = 'ssh';
  process.env.CODEBUDDY_SSH_HOST = 'hoteExemple';
  process.env.CODEBUDDY_SSH_HOSTS = JSON.stringify({
    hosts: { hoteExemple: { host: 'hoteExemple.example', user: 'buddy' } },
  });
  const mockSpawn = vi.fn((_cmd: string, _args: string[]) => {
    const proc = createMockProcess();
    setImmediate(() => {
      proc.stdout!.emit('data', Buffer.from(STDOUT));
      proc.stderr!.emit('data', Buffer.from(STDERR));
      proc.emit('close', 0);
    });
    return proc;
  });
  vi.spyOn(sshSandboxModule, 'createSshSandbox').mockImplementation(
    (config) => new SshSandbox({ ...config, hasSshClient: () => true, spawn: mockSpawn }),
  );
}

describe('sandbox bridge: timedOut must not be inferred from stderr text', () => {
  let cwd: string;
  let workspace: string;
  beforeEach(() => {
    cwd = process.cwd();
    workspace = makeTmpDir('timeout-workspace-');
    process.chdir(workspace);
    delete process.env.CODEBUDDY_NATIVE_SANDBOX;
    delete process.env.CODEBUDDY_SANDBOX_BACKEND;
    delete process.env.CODEBUDDY_SSH_HOST;
    delete process.env.CODEBUDDY_SSH_HOSTS;
    delete process.env.CODEBUDDY_SSH_HOSTS_FILE;
    resetExecPolicy();
    resetPermissionModeManager();
    clearPermissionsCache();
    PolicyEngine.getInstance().releaseKillSwitch();
    getPermissionModeManager().setMode('default');
  });

  afterEach(() => {
    process.chdir(cwd);
    removeTestDir(workspace);
    delete process.env.CODEBUDDY_SANDBOX_BACKEND;
    delete process.env.CODEBUDDY_SSH_HOST;
    delete process.env.CODEBUDDY_SSH_HOSTS;
    delete process.env.CODEBUDDY_SSH_HOSTS_FILE;
    vi.restoreAllMocks();
    PolicyEngine.getInstance().releaseKillSwitch();
    resetExecPolicy();
    resetPermissionModeManager();
    clearPermissionsCache();
  });

  it('SSH: exit 0 with "timed out" in stderr is not an expiry (bridge)', async () => {
    installSshBackendWithSuccessfulCommand();
    const sandboxed = await executeInWorkspaceSandbox('npm run build', process.cwd(), 5000);
    expect(sandboxed.available).toBe(true);
    expect(sandboxed.result).toMatchObject({ backend: 'ssh', exitCode: 0, stdout: STDOUT });
    expect(sandboxed.result?.timedOut).toBe(false);
  });

  it('SSH: BashTool.execute reports success with the output', async () => {
    installSshBackendWithSuccessfulCommand();
    const tool = new BashTool();
    const result = await tool.execute('npm run build', 5000);
    tool.dispose();
    expect(result.error ?? '').not.toContain('timed out after');
    expect(result.success).toBe(true);
    expect(result.output).toContain('artefact construit');
  });

  it('SSH: streaming path reports success with the output', async () => {
    installSshBackendWithSuccessfulCommand();
    const tool = new BashTool();
    const gen = tool.executeStreaming('npm run build', 5000);
    let step = await gen.next();
    while (!step.done) step = await gen.next();
    tool.dispose();
    const result = step.value;
    expect(result.error ?? '').not.toContain('timed out after');
    expect(result.success).toBe(true);
  });

  it('Docker: exit 0 with "timed out" in stderr is not an expiry (bridge)', async () => {
    // Force the Docker branch: native sandbox unavailable, Docker available.
    vi.spyOn(osSandboxModule, 'sandboxCapabilityProbeInstalled').mockReturnValue(false);
    vi.spyOn(osSandboxModule, 'createSandboxForMode').mockResolvedValue({
      updateConfig: vi.fn(),
      isAvailable: vi.fn(async () => false),
      getBackend: vi.fn(() => 'none'),
    } as unknown as Awaited<ReturnType<typeof osSandboxModule.createSandboxForMode>>);
    vi.spyOn(DockerSandbox, 'isAvailableCached').mockResolvedValue(true);
    vi.spyOn(DockerSandbox, 'hasLocalImageCached').mockResolvedValue(false);
    // Same shape DockerSandbox.execute returns on a normal exit (docker-sandbox.ts:410-417).
    vi.spyOn(DockerSandbox.prototype, 'execute').mockResolvedValue({
      success: true,
      output: STDOUT,
      error: STDERR,
      exitCode: 0,
      durationMs: 3,
      containerId: 'c1',
    });
    vi.spyOn(DockerSandbox.prototype, 'cleanup').mockResolvedValue(undefined);

    const sandboxed = await executeInWorkspaceSandbox('npm run build', process.cwd(), 5000);
    expect(sandboxed.available).toBe(true);
    expect(sandboxed.result).toMatchObject({ backend: 'docker', exitCode: 0, stdout: STDOUT });
    expect(sandboxed.result?.timedOut).toBe(false);
  });
});
