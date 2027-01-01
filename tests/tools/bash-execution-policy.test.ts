import * as osSandbox from '../../src/sandbox/os-sandbox.js';
import { DockerSandbox } from '../../src/sandbox/docker-sandbox.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as ripgrep from '../../src/utils/ripgrep-path.js';
import { EventEmitter } from 'node:events';
import * as host from '../../src/utils/shell-configuration.js';
import { resetExecPolicy } from '../../src/sandbox/execpolicy.js';
import { clearPermissionsCache } from '../../src/security/declarative-rules.js';
import {
  getPermissionModeManager,
  resetPermissionModeManager,
} from '../../src/security/permission-modes.js';
import { PolicyEngine } from '../../src/security/policy-engine.js';
import { realPathOf } from '../../src/security/protected-project-paths.js';
import * as sshSandboxModule from '../../src/sandbox/ssh-sandbox.js';
import { SshSandbox } from '../../src/sandbox/ssh-sandbox.js';
import { describeSandboxAttempt } from '../../src/tools/bash/unconfined-escalation.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { NATIVE_GIT_TOOL_GUIDANCE } from '../../src/utils/git-tool-guidance.js';
import {
  evaluateShellExecution,
  executeInWorkspaceSandbox,
  executableIdentitiesStillMatch,
  isSandboxBoundaryFailure,
} from '../../src/tools/bash/execution-policy.js';
import * as executionPolicyModule from '../../src/tools/bash/execution-policy.js';
import * as nativeSandbox from '../../src/security/native-sandbox.js';
import { USER_DATA_REFUSAL, withUserDataScope } from '../../src/security/user-data-scope.js';
import { requireLinuxSandbox, sandboxAvailable } from '../helpers/sandbox-availability.js';

describe('Bash runtime execution policy', () => {
  beforeEach(() => {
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
    delete process.env.CODEBUDDY_NATIVE_SANDBOX;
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

  it('reports the missing backend before PowerShell incompatibility in preview and dispatch', async () => {
    vi.spyOn(osSandbox, 'sandboxCapabilityProbeInstalled').mockReturnValue(false);
    vi.spyOn(osSandbox, 'detectCapabilities').mockResolvedValue({ recommended: 'none' } as never);
    vi.spyOn(osSandbox, 'createSandboxForMode').mockResolvedValue({
      updateConfig: vi.fn(), isAvailable: async () => false, getBackend: () => 'none',
    } as never);
    vi.spyOn(host, 'getShellConfiguration').mockReturnValue({
      shell: 'powershell', executable: 'pwsh.exe', argsPrefix: ['-Command'],
    });
    const reason = await executionPolicyModule.workspaceSandboxUnavailableReason('echo ok', process.cwd());
    expect(reason).toBe('No native or Docker workspace sandbox is available');
    expect(await executeInWorkspaceSandbox('echo ok', process.cwd(), 1000)).toMatchObject({
      available: false, unavailableBackend: true, reason,
    });
  });

  it('selects the Linux interpreter at workspace dispatch and reports native syntax', async () => {
    vi.spyOn(osSandbox, 'sandboxCapabilityProbeInstalled').mockReturnValue(false);
    vi.spyOn(osSandbox, 'createSandboxForMode').mockResolvedValue({
      updateConfig: vi.fn(), isAvailable: async () => false, getBackend: () => 'docker',
    } as never);
    vi.spyOn(DockerSandbox, 'isAvailableCached').mockResolvedValue(true);
    vi.spyOn(DockerSandbox, 'hasLocalImageCached').mockResolvedValue(false);
    vi.spyOn(DockerSandbox.prototype, 'cleanup').mockResolvedValue(undefined);
    const execute = vi.spyOn(DockerSandbox.prototype, 'execute').mockResolvedValue({
      success: true, output: '', exitCode: 0, durationMs: 1,
    } as never);
    const hostShell = vi.spyOn(host, 'getShellConfiguration').mockReturnValue({
      shell: 'powershell', executable: 'C:\\Shell\\pwsh.exe', argsPrefix: ['-Command'],
    });
    const run = (line: string) => executeInWorkspaceSandbox(line, process.cwd(), 1000);
    expect(await run('git status')).toMatchObject({ available: true });
    expect.soft(execute.mock.instances[0]).toMatchObject({ config: { shell: { executable: '/bin/sh', argsPrefix: ['-c'] } } });
    expect.soft(await run('Get-Location')).toMatchObject({ available: false, reason: expect.stringMatching(/PowerShell/) });
    expect.soft(execute).toHaveBeenCalledOnce();
    vi.spyOn(osSandbox, 'detectCapabilities').mockResolvedValue({ recommended: 'docker' } as never);
    for (const text of ['git diff HEAD~1', 'git diff --unified=3', 'git log --author=dev@example.com']) {
      expect(await executionPolicyModule.workspaceSandboxUnavailableReason(text)).toBeNull();
      expect(await run(text)).toMatchObject({ available: true });
    }
    for (const text of [host.shellWorkingDirectoryCommand('pwd', host.getShellConfiguration()), host.shellListFilesCommand('.', host.getShellConfiguration())]) {
      const reason = await executionPolicyModule.workspaceSandboxUnavailableReason(text);
      expect(reason).toMatch(/PowerShell/);
      expect(await run(text)).toMatchObject({ available: false, reason });
    }
    hostShell.mockReturnValue({ shell: 'bash', executable: 'fish', argsPrefix: ['-c'] });
    expect(await run('pwd')).toMatchObject({ available: false });
    expect(await executionPolicyModule.workspaceSandboxUnavailableReason('pwd')).toMatch(/interpréteur/);
    hostShell.mockReturnValue({ shell: 'bash', executable: '/opt/local/bash', argsPrefix: ['-c'] });
    await run('pwd');
    expect(execute.mock.instances.at(-1)).toMatchObject({ config: { shell: { executable: '/opt/local/bash', argsPrefix: ['-c'] } } });
  });

  it('does not demand approval for a cwd under the macOS canonical /private prefix', async () => {
    // After `cd $TMPDIR` the bash tool stores the realpath (/private/var/folders/…);
    // that prefix must not turn a sandboxed `pwd` into an approval prompt.
    await expect(
      evaluateShellExecution('pwd', '/private/var/folders/df/x/T/code-buddy-work')
    ).resolves.toMatchObject({ action: 'sandbox' });
  });

  it('binds the approval to the selected shell and its words', async () => {
    vi.spyOn(host, 'getShellConfiguration').mockReturnValue({ executable: 'cmd.exe', shell: 'cmd', argsPrefix: ['/c'] });
    const result = await evaluateShellExecution('git diff src\\file', process.cwd());
    expect.soft(result.executableIdentities[0]?.token).toBe('cmd.exe');
    expect(result.parsedSegments[0]).toEqual(['git', 'diff', 'src\\file']);
  });

  it('keeps read-only commands inside the workspace sandbox', async () => {
    await expect(evaluateShellExecution('cat README.md', process.cwd())).resolves.toMatchObject(
      process.platform === 'win32' ? { action: 'ask', reviewOnly: true } : { action: 'sandbox' },
    );
    await expect(
      evaluateShellExecution('git status --short', process.cwd())
    ).resolves.toMatchObject({
      action: 'sandbox',
    });
  });

  it.each([
    '.',
    process.cwd(),
    '~/projets/depot-exemple',
  ])('keeps a read-only git -C %s chain sandboxed in dontAsk mode', async (gitRoot) => {
    getPermissionModeManager().setMode('dontAsk');

    await expect(
      evaluateShellExecution(`pwd && git -C ${gitRoot} status -sb | head -3`, process.cwd()),
    ).resolves.toMatchObject(process.platform === 'win32'
      ? { action: 'ask', reviewOnly: true } : { action: 'sandbox' });
  });

  it.skipIf(!sandboxAvailable())(
    'keeps the caller HOME spelling available to the Docker workspace sandbox',
    async () => {
      const sandboxed = await executeInWorkspaceSandbox('printf %s "$HOME"', process.cwd(), 30000);

      if (!sandboxed.available || sandboxed.result?.backend !== 'docker') return;

      expect(sandboxed.result.stdout.trim()).toBe(os.homedir());
    },
  );

  it('asks for exact authority when an operation crosses the sandbox boundary', async () => {
    await expect(evaluateShellExecution('npm install', process.cwd())).resolves.toMatchObject({
      action: 'ask',
    });
  });

  it('retains deterministic denials', async () => {
    await expect(evaluateShellExecution('rm -rf /', process.cwd())).resolves.toMatchObject({
      action: 'deny',
    });
  });

  it.each([2, 126, 127])('does not turn application exit %i into a host escalation', (exitCode) => {
    expect(isSandboxBoundaryFailure({
      exitCode,
      stdout: '',
      stderr: exitCode === 127 ? 'command not found' : 'permission denied',
      duration: 1,
      timedOut: false,
      backend: 'docker',
      sandboxed: true,
    })).toBe(false);
  });

  // Relecture « première heure » (16/10/2026) : le test d'un modèle a lancé
  // `LISTE_TEST_DIR=. npm test`. La commande a tourné une fois dans le bac à
  // sable (son rmSync a supprimé test/), puis la relance hors bac à sable a été
  // refusée en headless. Le modèle n'a reçu que « this operation was not
  // executed », a cru que rien n'avait tourné et a cherché test/ pendant 7 min.
  describe('refused host retry after a sandbox boundary failure', () => {
    const boundaryAttempt = {
      available: true as const,
      result: {
        exitCode: 1,
        stdout: 'TEST_RUN_OUTPUT',
        stderr: "rm: cannot remove '.': Permission denied",
        duration: 1,
        timedOut: false,
        backend: 'landlock' as const,
        sandboxed: true,
      },
    };

    beforeEach(() => {
      vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
      (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    });

    it.skipIf(process.platform !== 'linux' || process.arch !== 'x64').each([false, true])(
      'keeps output, hints and a single real launch despite child bwrap text (streaming=%s)', async (streaming, context) => {
        const probe = spawnSync('bwrap', ['--unshare-user', '--unshare-pid', '--ro-bind', '/', '/', '/bin/true'], { timeout: 5000 });
        if (probe.status !== 0) context.skip(probe.error?.message ?? probe.stderr.toString());
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-launch-'));
        const backend = streaming ? 'landlock' : 'bubblewrap';
        const tool = new BashTool();
        const question = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation');
        osSandbox.setSandboxCapabilityProbe(() => ({ recommended: backend, bubblewrap: true, landlock: true, docker: false, seatbelt: false }));
        try {
          const box = new osSandbox.OSSandbox({ backend, workDir: root, readWritePaths: [root], allowNetwork: true });
          vi.spyOn(osSandbox, 'createSandboxForMode').mockResolvedValue(box);
          const diagnostic = streaming ? 'cannot create /outside/file: Permission denied'
            : "fatal: Unable to create '/repo/.git/index.lock': Read-only file system";
          fs.writeFileSync(path.join(root, 'fixture.sh'), `echo x >> effects\necho CHILD\necho "bwrap: ${diagnostic}" >&2\nexit 1\n`);
          const run = async () => {
            if (!streaming) return tool.execute('bash fixture.sh', 5000, root);
            const stream = tool.executeStreaming('bash fixture.sh', 5000, root);
            let step = await stream.next();
            while (!step.done) step = await stream.next();
            return step.value;
          };
          const result = await run();
          expect(result.error).toContain('CHILD');
          expect(result.error).toContain(diagnostic);
          expect(result.error).toContain('already ran once');
          expect(result.error).toContain(streaming ? '--add-dir' : 'native git tool');
          expect(question).not.toHaveBeenCalled();
          expect(fs.readFileSync(path.join(root, 'effects'), 'utf8')).toBe('x\n');
        } finally {
          tool.dispose();
          osSandbox.setSandboxCapabilityProbe(null);
          fs.rmSync(root, { recursive: true, force: true });
        }
      });

    it.each([false, undefined, true])('does not claim a broker ran the command with setup=%s', async setupCompleted => {
      vi.spyOn(executionPolicyModule, 'executeInWorkspaceSandbox').mockResolvedValue({
        available: true, result: { ...boundaryAttempt.result, setupCompleted, brokered: true, stdout: '', stderr: 'broker: Permission denied' },
      });
      const question = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation');
      const tool = new BashTool();
      try {
        const result = await tool.execute(process.platform === 'win32' ? 'git status' : 'cat README.md');
        expect(result.error).toContain(setupCompleted === false ? 'did not start' : 'may have run');
        expect(result.error).not.toContain('already ran once');
        expect(result.error).toContain('broker: Permission denied');
        expect(executionPolicyModule.executeInWorkspaceSandbox).toHaveBeenCalledOnce();
        expect(question).not.toHaveBeenCalled();
      } finally { tool.dispose(); }
    });

    it('distinguishes a silent broker from a direct launch after setup', () => {
      const silent = { ...boundaryAttempt.result, setupCompleted: true, stdout: '', stderr: '' };
      expect(describeSandboxAttempt({ ...silent, brokered: true })).toContain('may have run');
      expect(describeSandboxAttempt({ ...silent, brokered: false })).toContain('already ran once');
    });

    it('tells the model the command already ran in the sandbox and returns that output', async () => {
      vi.spyOn(executionPolicyModule, 'executeInWorkspaceSandbox').mockResolvedValue(boundaryAttempt as never);
      const tool = new BashTool();
      const result = await tool.execute(process.platform === 'win32' ? 'git status' : 'cat README.md');
      tool.dispose();

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/already ran once inside the workspace sandbox/i);
      expect(result.error).toContain('TEST_RUN_OUTPUT');
      expect(result.error).toContain('Permission denied');
      expect(result.error).toMatch(/exit code 1/);
      expect(result.error).not.toContain('needs approval');
    });

    it('does the same on the streaming path', async () => {
      vi.spyOn(executionPolicyModule, 'executeInWorkspaceSandbox').mockResolvedValue(boundaryAttempt as never);
      const tool = new BashTool();
      const gen = tool.executeStreaming(process.platform === 'win32' ? 'git status' : 'cat README.md', 10000);
      let step = await gen.next();
      while (!step.done) step = await gen.next();
      tool.dispose();

      expect(step.value.success).toBe(false);
      expect(step.value.error).toMatch(/already ran once inside the workspace sandbox/i);
      expect(step.value.error).toContain('TEST_RUN_OUTPUT');
    });

    it.each([false, true])('preserves a refused Git read scope in headless feedback (streaming=%s)', async streaming => {
      vi.spyOn(executionPolicyModule, 'executeInWorkspaceSandbox').mockResolvedValue({
        available: false, reason: 'Workspace sandbox read access refused: Unsafe Git metadata root',
      });
      const tool = new BashTool();
      try {
        let result;
        if (streaming) {
          const gen = tool.executeStreaming('git status', 10_000);
          let step = await gen.next();
          while (!step.done) step = await gen.next();
          result = step.value;
        } else result = await tool.execute('git status');
        expect(result.success).toBe(false);
        expect(result.error).toContain('Unsafe Git metadata root');
        expect(result.error).toContain('native git tool');
      } finally { tool.dispose(); }
    });
  });

  it('keeps Git guidance when workspace preparation refuses metadata before any question', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-preparation-')));
    const cwd = path.join(root, 'project');
    const metadata = path.join(root, 'metadata');
    const tool = new BashTool();
    try {
      // Valid empty Git inventory, but its metadata is in a masked root.
      fs.mkdirSync(cwd);
      fs.mkdirSync(path.join(metadata, 'objects'), { recursive: true });
      fs.mkdirSync(path.join(metadata, 'refs'));
      fs.writeFileSync(path.join(metadata, 'HEAD'), 'ref: refs/heads/main\n');
      fs.writeFileSync(path.join(cwd, '.git'), 'gitdir: ../metadata\n');
      vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', metadata);
      const question = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
      const buffered = await tool.execute('git status', 5000, cwd);
      const stream = tool.executeStreaming('git status', 5000, cwd);
      let step = await stream.next();
      while (!step.done) step = await stream.next();
      for (const result of [buffered, step.value]) {
        expect(result.success).toBe(false);
        expect(result.error).toContain('Unsafe Git metadata root');
        expect.soft(result.error).toContain(NATIVE_GIT_TOOL_GUIDANCE);
      }
      expect(question).not.toHaveBeenCalled();
    } finally {
      tool.dispose();
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not suggest another Git tool when user data protection refuses execution', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-protected-')));
    const data = path.join(root, 'data.csv');
    const tool = new BashTool();
    osSandbox.setSandboxCapabilityProbe(() => ({
      bubblewrap: false, seatbelt: false, landlock: false, docker: false, recommended: 'none',
    }));
    try {
      fs.writeFileSync(data, 'fixture');
      const result = await withUserDataScope({ root, paths: [data] }, () => tool.execute('git status', 5000, root));
      expect(result).toMatchObject({ success: false, error: USER_DATA_REFUSAL });
    } finally {
      osSandbox.setSandboxCapabilityProbe(null);
      tool.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])('keeps a refused skills workspace closed across turns (streaming=%s)', async streaming => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'closed-workspace-')));
    const skills = path.join(root, 'skills');
    fs.mkdirSync(skills);
    vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', skills);
    const question = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
    const tool = new BashTool();
    try {
      expect((await tool.execute('cd skills', 5000, root)).success).toBe(true);
      const run = async () => {
        if (!streaming) return tool.execute('ls');
        const stream = tool.executeStreaming('ls');
        let step = await stream.next();
        while (!step.done) step = await stream.next();
        return step.value;
      };
      const result = await run();
      expect(question).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/unsafe native sandbox project root/i) });
    } finally {
      tool.dispose();
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('never classifies an isolation refusal as a missing backend', async () => {
    vi.spyOn(osSandbox, 'createSandboxForMode').mockResolvedValue({
      updateConfig: vi.fn(), isAvailable: async () => true, getBackend: () => 'bubblewrap',
      execShellTracked: async () => ({ sandboxed: false, exitCode: 1 }),
    } as never);
    const result = await executeInWorkspaceSandbox('echo fixture', process.cwd(), 1000);
    expect(result.available).toBe(false);
    expect(result.unavailableBackend).not.toBe(true);
  });

  it.each(['grep', 'argv'])('keeps %s closed on a denied workspace', async kind => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'closed-argv-')));
    const tool = new BashTool();
    try {
      fs.writeFileSync(path.join(root, 'public.txt'), 'fixture');
      expect((await tool.execute('cd .', 5000, root)).success).toBe(true);
      vi.spyOn(osSandbox, 'createSandboxForMode').mockRejectedValue(new Error('workspace refused'));
      const result = kind === 'grep' ? await tool.grep('fixture') : await tool.shellFreeExec([process.execPath, '--version']);
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('workspace refused') });
    } finally {
      tool.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['bwrap', 'seatbelt', 'true', 'landlock', 'none'])('protects direct argv data with native option %s', async option => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-argv-')));
    const data = path.join(root, 'data.csv');
    fs.writeFileSync(data, 'original');
    const tool = new BashTool();
    const backend = option === 'seatbelt' ? 'seatbelt' : option === 'none' ? 'none' : 'bubblewrap';
    process.env.CODEBUDDY_NATIVE_SANDBOX = option === 'none' ? 'true' : option;
    osSandbox.setSandboxCapabilityProbe(() => ({
      bubblewrap: backend === 'bubblewrap', seatbelt: backend === 'seatbelt', landlock: false, docker: false, recommended: backend,
    }));
    const wrapper = vi.spyOn(nativeSandbox, 'confineSpawn').mockReturnValue({ ok: false, error: 'wrong launcher' });
    const question = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
    const exec = vi.spyOn(osSandbox.OSSandbox.prototype, 'exec').mockResolvedValue({
      backend, sandboxed: true, exitCode: 1, duration: 1, stdout: '', stderr: 'read-only fixture', timedOut: false,
    });
    try {
      const argv = [process.execPath, '-e', "require('fs').writeFileSync('data.csv', 'changed')"];
      const result = await withUserDataScope({ root, paths: [data] }, () => tool.shellFreeExec(argv, 5000, root));
      expect(wrapper.mock.calls.length).toBe(0);
      expect(question).not.toHaveBeenCalled();
      if (option === 'none' || option === 'landlock') {
        expect(exec).not.toHaveBeenCalled();
        expect(result.error).toContain(USER_DATA_REFUSAL);
      } else {
        expect(exec).toHaveBeenCalledWith(argv[0], argv.slice(1));
        expect(exec.mock.instances[0]!.getConfig()).toMatchObject({
          mode: 'workspace-write', allowUnsandboxed: false, readOnlyPaths: expect.arrayContaining([data]),
        });
        expect(result.error).toBe('read-only fixture');
      }
      expect(fs.readFileSync(data, 'utf8')).toBe('original');
    } finally {
      osSandbox.setSandboxCapabilityProbe(null);
      tool.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(['linux', 'darwin'].includes(process.platform))('confines protected direct argv writes on the native OS', async context => {
    if (process.platform === 'linux') requireLinuxSandbox(context);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-argv-')));
    const data = path.join(root, 'data.csv');
    fs.writeFileSync(data, 'original');
    process.env.CODEBUDDY_NATIVE_SANDBOX = process.platform === 'darwin' ? 'seatbelt' : 'bwrap';
    const tool = new BashTool();
    try {
      await withUserDataScope({ root, paths: [data] }, async () => {
        const write = (file: string) => tool.shellFreeExec([process.execPath, '-e',
          "require('fs').writeFileSync(process.argv[1], 'changed')", file], 5000, root);
        const control = await write('new.csv');
        expect(control.success, control.error).toBe(true);
        expect(fs.readFileSync(path.join(root, 'new.csv'), 'utf8')).toBe('changed');
        expect((await write('data.csv')).success).toBe(false);
        expect(fs.readFileSync(data, 'utf8')).toBe('original');
      });
    } finally {
      tool.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('asks for exact argv only when no native backend is available', async () => {
    vi.spyOn(osSandbox, 'createSandboxForMode').mockResolvedValue({ isAvailable: async () => false } as never);
    const question = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
    const tool = new BashTool();
    const argv = [process.execPath, '--version'];
    try {
      expect((await tool.shellFreeExec(argv)).success).toBe(false);
      expect(question).toHaveBeenCalledWith(expect.objectContaining({
        filename: JSON.stringify(argv), forcePrompt: true, detail: expect.objectContaining({ sandboxEscalation: 'unavailable' }),
      }), 'bash');
    } finally { tool.dispose(); }
  });

  it('bounds grep to the session before dispatch, including directory links', async () => {
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'grep-boundary-')));
    const root = path.join(parent, 'project');
    const outside = path.join(parent, 'other');
    const tool = new BashTool();
    try {
      fs.mkdirSync(root);
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(root, 'alias'), 'junction');
      fs.writeFileSync(path.join(outside, 'public.txt'), 'fixture');
      expect((await tool.execute('cd .', 5000, root)).success).toBe(true);
      const prepare = vi.spyOn(osSandbox, 'createSandboxForMode').mockRejectedValue(new Error('unexpected dispatch'));
      for (const target of ['../other', outside, 'alias', 'alias/public.txt']) {
        expect(await tool.grep('fixture', target)).toMatchObject({ success: false, error: expect.stringMatching(/outside.*workspace/i) });
      }
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      tool.dispose();
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('does not retry a search after a child reports a mount error', async context => {
    const probe = spawnSync('bwrap', ['--unshare-user', '--unshare-pid', '--ro-bind', '/', '/', '/bin/true'], { timeout: 5000 });
    if (probe.status !== 0) context.skip(probe.error?.message ?? probe.stderr.toString());
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'search-once-'));
    const binary = path.join(root, 'rg');
    const tool = new BashTool();
    osSandbox.setSandboxCapabilityProbe(() => ({
      recommended: 'bubblewrap', bubblewrap: true, landlock: false, docker: false, seatbelt: false,
    }));
    try {
      fs.writeFileSync(binary, '#!/bin/sh\necho "bwrap: Can\'t mkdir fixture: Read-only file system" >&2\nexit 1\n', { mode: 0o755 });
      vi.spyOn(ripgrep, 'getRipgrepPath').mockReturnValue(binary);
      const box = new osSandbox.OSSandbox({ mode: 'read-only', workDir: root, allowNetwork: true });
      const prepare = vi.spyOn(osSandbox, 'createSandboxForMode').mockResolvedValue(box);
      expect((await tool.execute('cd .', 5000, root)).success).toBe(true);
      const result = await tool.grep('fixture');
      expect(result.error).toContain("Can't mkdir fixture");
      expect(prepare).toHaveBeenCalledOnce();
    } finally {
      osSandbox.setSandboxCapabilityProbe(null);
      tool.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.for(['arguments', 'native'])('prunes masked paths in recursive grep with a linked binary (%s)', async (mode, context) => {
    if (process.platform === 'win32') return context.skip('POSIX binary link and native sandbox');
    if (mode === 'native' && process.platform === 'linux') requireLinuxSandbox(context);
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'grep-prune-')));
    const root = path.join(parent, 'project');
    const skills = path.join(root, 'nested', 'skills[1]');
    const profile = path.join(root, 'profile');
    const tool = new BashTool();
    const binary = fs.realpathSync(ripgrep.getRipgrepPath());
    const link = path.join(parent, 'rg');
    vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', skills);
    vi.stubEnv('CODEBUDDY_HOME', profile);
    try {
      fs.mkdirSync(profile, { recursive: true });
      fs.mkdirSync(path.join(root, 'sub'));
      fs.writeFileSync(path.join(profile, 'private.txt'), 'fixture hidden');
      fs.symlinkSync(binary, link);
      vi.spyOn(ripgrep, 'getRipgrepPath').mockReturnValue(link);
      fs.mkdirSync(path.join(skills, 'imported-probe'), { recursive: true });
      fs.writeFileSync(path.join(skills, 'imported-probe', 'SKILL.md'), 'fixture hidden');
      for (const name of ['secrets.json', 'credentials.json', 'passwords.csv', 'TOKENS.json']) {
        fs.writeFileSync(path.join(root, 'nested', name), 'fixture hidden');
      }
      fs.writeFileSync(path.join(root, 'nested', 'public.txt'), 'fixture public');
      expect((await tool.execute('cd .', 5000, root)).success).toBe(true);
      const prepare = vi.spyOn(osSandbox, 'createSandboxForMode');
      if (mode === 'arguments') {
        // Exercise the generated globs with real rg on synthetic files independently of OS support.
        const exec = vi.fn(async (file: string, args: string[]) => {
          expect(file).toBe(binary);
          const cwd = prepare.mock.calls.at(-1)![1];
          const result = spawnSync(file, args, { cwd, encoding: 'utf8' });
          return { sandboxed: true, exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
        });
        prepare.mockResolvedValue({ updateConfig: vi.fn(), exec } as never);
      }
      for (const target of ['.', 'nested', path.join(root, 'nested'), '..']) {
        if (target === '..') expect((await tool.execute('cd sub', 5000, root)).success).toBe(true);
        const result = await tool.grep('fixture', target);
        expect(result.success, result.error).toBe(true);
        expect(result.output).toContain('public.txt');
        expect.soft(result.output).not.toContain('hidden');
        expect(prepare).toHaveBeenLastCalledWith('read-only', root, expect.arrayContaining([link, binary]));
      }
      expect(await tool.grep('fixture', '../profile/private.txt')).toMatchObject({
        success: false, error: expect.stringMatching(/protected/i),
      });
    } finally {
      tool.dispose();
      vi.unstubAllEnvs();
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('excludes imported skills and classified file names from grep', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'closed-grep-')));
    const skills = path.join(root, 'skills');
    const tool = new BashTool();
    vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', skills);
    try {
      fs.mkdirSync(skills);
      fs.writeFileSync(path.join(skills, 'notes.txt'), 'fixture');
      fs.writeFileSync(path.join(root, 'fixture.key'), 'fixture');
      expect((await tool.execute('cd .', 5000, root)).success).toBe(true);
      for (const file of ['skills/notes.txt', 'fixture.key']) {
        expect(await tool.grep('fixture', file)).toMatchObject({ success: false, error: expect.stringMatching(/protected/i) });
      }
    } finally {
      tool.dispose();
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('recognizes an explicit filesystem boundary denial', () => {
    expect(isSandboxBoundaryFailure({
      exitCode: 1,
      stdout: '',
      stderr: 'read-only file system',
      duration: 1,
      timedOut: false,
      backend: 'docker',
      sandboxed: true,
    })).toBe(true);
  });

  it('binds exact approvals to the resolved executable and detects replacement before spawn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebuddy-executable-id-'));
    const windows = process.platform === 'win32';
    if (windows) vi.stubEnv('PATHEXT', '.EXE;.CMD;.BAT;.COM');
    const executable = path.join(dir, windows ? 'policy-probe.CMD' : 'policy-probe');
    const probe = (value: string) => windows ? `@echo ${value}\r\n` : `#!/bin/sh\necho ${value}\n`;
    const previousPath = process.env.PATH;
    fs.writeFileSync(executable, probe('first'));
    fs.chmodSync(executable, 0o755);
    process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ''}`;

    try {
      const first = await evaluateShellExecution('policy-probe --version', process.cwd());
      expect(first.executableIdentities).toEqual(expect.arrayContaining([
        expect.objectContaining({
          token: 'policy-probe',
          kind: 'file',
          resolvedPath: realPathOf(executable),
        }),
      ]));
      expect(executableIdentitiesStillMatch(first, process.cwd())).toBe(true);

      fs.writeFileSync(executable, probe('replacement-with-different-size'));
      fs.chmodSync(executable, 0o755);
      expect(executableIdentitiesStillMatch(first, process.cwd())).toBe(false);

      const second = await evaluateShellExecution('policy-probe --version', process.cwd());
      expect(second.approvalKey).not.toBe(first.approvalKey);
    } finally {
      vi.unstubAllEnvs();
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it.each([
    'SSH connection failed: Permission denied (publickey).',
    'SSH connection failed: ssh: Could not resolve hostname hoteExemple.example: Name or service not known',
    'SSH connection failed: connect to host hoteExemple.example port 22: Connection refused',
  ])('never treats an SSH transport failure as a sandbox boundary escalation (%s)', (stderr) => {
    expect(isSandboxBoundaryFailure({
      exitCode: 255,
      stdout: '',
      stderr,
      duration: 12,
      timedOut: false,
      backend: 'ssh',
      sandboxed: true,
    })).toBe(false);
  });

  describe('executeInWorkspaceSandbox with explicit SSH backend', () => {
    function createMockProcess(): sshSandboxModule.SshChildProcessLike & EventEmitter {
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      const stdin = { write: vi.fn(), end: vi.fn() };
      const proc = new EventEmitter() as EventEmitter & sshSandboxModule.SshChildProcessLike;
      proc.stdout = stdout;
      proc.stderr = stderr;
      proc.stdin = stdin;
      proc.pid = 4242;
      proc.kill = vi.fn(() => true);
      return proc;
    }

    it('executes command via SshSandbox when CODEBUDDY_SANDBOX_BACKEND=ssh', async () => {
      process.env.CODEBUDDY_SANDBOX_BACKEND = 'ssh';
      process.env.CODEBUDDY_SSH_HOST = 'hoteExemple';
      process.env.CODEBUDDY_SSH_HOSTS = JSON.stringify({
        hosts: {
          hoteExemple: {
            host: 'hoteExemple.example',
            user: 'buddy',
          },
        },
      });

      const mockSpawn = vi.fn((_cmd: string, _args: string[]) => {
        const proc = createMockProcess();
        setImmediate(() => {
          proc.stdout.emit('data', Buffer.from('remote output\n'));
          proc.emit('close', 0);
        });
        return proc;
      });

      vi.spyOn(sshSandboxModule, 'createSshSandbox').mockImplementation((config) => {
        return new SshSandbox({
          ...config,
          hasSshClient: () => true,
          spawn: mockSpawn,
        });
      });

      const sandboxed = await executeInWorkspaceSandbox('echo "remote test"', process.cwd(), 5000);
      expect(sandboxed.available).toBe(true);
      expect(mockSpawn.mock.results[0]?.value.stdin.write).toHaveBeenCalledWith(
        expect.stringContaining("export CODEBUDDY_TOOL_SUBPROCESS='1'"),
      );
      expect(sandboxed.result).toMatchObject({
        backend: 'ssh',
        sandboxed: true,
        exitCode: 0,
        stdout: 'remote output\n',
      });
    });

    it('returns SSH failure and never proposes nor executes direct local fallback on transport refusal', async () => {
      process.env.CODEBUDDY_SANDBOX_BACKEND = 'ssh';
      process.env.CODEBUDDY_SSH_HOST = 'hoteExemple';
      process.env.CODEBUDDY_SSH_HOSTS = JSON.stringify({
        hosts: {
          hoteExemple: {
            host: 'hoteExemple.example',
            user: 'buddy',
          },
        },
      });

      const mockSpawn = vi.fn((_cmd: string, _args: string[]) => {
        const proc = createMockProcess();
        setImmediate(() => {
          proc.stderr.emit('data', Buffer.from('Permission denied (publickey).\n'));
          proc.emit('close', 255);
        });
        return proc;
      });

      vi.spyOn(sshSandboxModule, 'createSshSandbox').mockImplementation((config) => {
        return new SshSandbox({
          ...config,
          hasSshClient: () => true,
          spawn: mockSpawn,
        });
      });

      // 1. Verify executeInWorkspaceSandbox directly
      const sandboxed = await executeInWorkspaceSandbox('git status', process.cwd(), 5000);
      expect(sandboxed.available).toBe(true);
      expect(sandboxed.result).toBeDefined();
      expect(sandboxed.result?.backend).toBe('ssh');
      expect(sandboxed.result?.exitCode).toBe(255);
      expect(sandboxed.result?.stderr).toContain('Permission denied (publickey)');

      // Critical check: isSandboxBoundaryFailure must return false
      expect(isSandboxBoundaryFailure(sandboxed.result!)).toBe(false);

      // 2. Verify full execution through BashTool: no direct approval asked, no host spawn executed
      const confirmationSpy = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation');

      const tool = new BashTool();
      const executeWithSpawnSpy = vi.spyOn(tool as unknown as { executeWithSpawn: () => unknown }, 'executeWithSpawn');
      const execResult = await tool.execute('git status');
      tool.dispose();

      // Verify no local escalation was proposed
      expect(confirmationSpy).not.toHaveBeenCalled();
      // Verify no local command was spawned on the host machine
      expect(executeWithSpawnSpy).not.toHaveBeenCalled();
      // Verify the SSH error is returned to caller with sandbox:ssh
      expect(execResult.error).toContain('Permission denied (publickey)');
      expect(execResult.error).toContain('[sandbox:ssh; exit code 255]');
    });
  });
});
