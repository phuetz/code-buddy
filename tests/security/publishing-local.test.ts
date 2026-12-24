import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withGitSafety, safeGitCommand } from '../../src/utils/git-safety.js';

const launch = vi.hoisted(() => vi.fn(() => { throw new Error('unexpected launch'); }));
vi.mock('child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: launch, spawnSync: launch, execFile: launch, execFileSync: launch,
}));
vi.mock('../../src/security/tracked-secret-shell.js', () => ({
  trackedSecretShellRefusal: async () => null, refuseTrackedSecretExecution: async () => null,
}));
beforeEach(() => { vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true'); });
afterEach(() => { vi.unstubAllEnvs(); launch.mockReset(); vi.clearAllMocks(); });

it('checks internal Git pushes in both forms, preserving local stash operations', () => {
  expect(() => withGitSafety(['-C', '.', 'push'], [])).toThrow(/Local-only/);
  expect(() => safeGitCommand('git push')).toThrow(/Local-only/);
  expect(withGitSafety(['stash', 'push'], [])).toContain('stash');
});
it('refuses the cloud deployment tool', async () => {
  const { DeployTool } = await import('../../src/tools/deploy-tool.js');
  expect(await new DeployTool().execute({ action: 'deploy', platform: 'fly' }))
    .toMatchObject({ success: false, error: expect.stringContaining('Local-only') });
  expect(launch).not.toHaveBeenCalled();
});
it('refuses delegated PR edits', async () => {
  const { addPRComment } = await import('../../src/commands/delegate.js');
  await expect(addPRComment(1, 'sample')).rejects.toThrow(/Local-only/);
  expect(launch).not.toHaveBeenCalled();
});
it('refuses the slash command before running helpers', async () => {
  const { handlePR } = await import('../../src/commands/handlers/pr-handlers.js');
  expect((await handlePR([])).entry?.content).toContain('Local-only');
  expect(launch).not.toHaveBeenCalled();
});
it.each(['github', 'gitlab'] as const)('refuses %s comments before shell execution', async type => {
  const { GitHubIntegration } = await import('../../src/integrations/github-integration.js');
  const service = new GitHubIntegration({ provider: { type, host: 'outside.invalid', apiUrl: 'https://outside.invalid' } });
  Object.assign(service, { bash: { execute: launch } });
  await expect(service.addPRComment(1, 'sample')).rejects.toThrow(/Local-only/);
  expect(launch).not.toHaveBeenCalled();
});
it('refuses image publication', async () => {
  const { DockerTool } = await import('../../src/tools/docker-tool.js');
  const tool = new DockerTool() as unknown as { execDocker(args: string[]): Promise<unknown> };
  await expect(tool.execDocker(['push', 'sample'])).resolves.toEqual({
    exitCode: 1, stdout: '', stderr: 'Local-only mode refuses Docker registry',
  });
  expect(launch).not.toHaveBeenCalled();
});
it('refuses cluster uploads', async () => {
  const { KubernetesTool } = await import('../../src/tools/kubernetes-tool.js');
  const tool = new KubernetesTool() as unknown as { execKubectl(args: string[]): Promise<unknown> };
  await expect(tool.execKubectl(['apply', '-f', 'sample'])).resolves.toEqual({
    exitCode: 1, stdout: '', stderr: 'Local-only mode refuses Kubernetes cluster',
  });
  expect(launch).not.toHaveBeenCalled();
});
it.each(['ssh', 'scp', 'adb'])('refuses device transfer through %s', async binary => {
  const { TransportProcessRunner } = await import('../../src/nodes/transports/process-runner.js');
  expect(() => new TransportProcessRunner().run(binary, [], 100)).toThrow(/Local-only/);
  expect(launch).not.toHaveBeenCalled();
});

vi.mock('@ngrok/ngrok', () => ({ default: { forward: launch } }));
vi.mock('../../cowork/src/main/utils/logger', () => ({ log: vi.fn(), logError: vi.fn() }));
vi.mock('../../cowork/src/main/remote/remote-config-store', () => ({
  remoteConfigStore: { getAll: () => ({ gateway: { tunnel: { enabled: true, type: 'ngrok', ngrok: { authToken: 'sample' } } } }) },
}));

it('rejects native Cowork tunnels before forwarding', async () => {
  const { tunnelManager } = await import('../../cowork/src/main/remote/tunnel-manager.js');
  const observe = vi.fn();
  tunnelManager.setStatusCallback(observe);
  expect(await tunnelManager.start(1234)).toBeNull();
  expect(observe).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('Local-only') }));
  expect(launch).not.toHaveBeenCalled();
});
it('refuses channel PR access', async () => {
  const { EnhancedCommands } = await import('../../src/channels/pro/enhanced-commands.js');
  expect(new EnhancedCommands().handlePR('sample', '1')).toMatchObject({ success: false, error: expect.stringContaining('Local-only') });
  expect(launch).not.toHaveBeenCalled();
});
it('refuses hosted speech before passing text to the CLI', async () => {
  const { synthesizeTextToSpeech } = await import('../../src/tools/text-to-speech-tool.js');
  await expect(synthesizeTextToSpeech({ text: 'sample', provider: 'edge-tts', outputPath: 'test.mp3' },
    { runtime: { spawn: launch } })).rejects.toThrow(/Local-only/);
  expect(launch).not.toHaveBeenCalled();
});
it.each(['modal', 'daytona', 'ssh'])('checks the %s runtime before sending work', async backend => {
  const { executeBackendLifecycleAction } = await import('../../src/agent/hermes-runtime-lifecycle.js');
  const action = executeBackendLifecycleAction(backend, 'wake', {
    env: {}, modalApp: 'sample', daytonaWorkspace: 'sample', sshHost: 'sample',
  });
  expect(action.detail).toContain('Local-only');
  expect(launch).not.toHaveBeenCalled();
});
it('does not send a research job to a remote workspace', async () => {
  const { buildResearchScriptJobArtifact } = await import('../../src/agent/research-script-job-artifact.js');
  const { runMaterializedResearchScriptJob } = await import('../../src/agent/research-script-job-runner.js');
  const job = buildResearchScriptJobArtifact({
    id: 'remote-sample', title: 'sample', goal: 'sample', language: 'javascript', inputContract: {}, outputContract: {},
    sandboxPolicy: { provider: 'remote', network: 'disabled', timeoutMs: 1000 },
  });
  const rootDir = mkdtempSync(join(tmpdir(), 'remote-job-'));
  try {
    await expect(runMaterializedResearchScriptJob(job, { rootDir })).rejects.toThrow(/Local-only/);
    expect(launch).not.toHaveBeenCalled();
  } finally { rmSync(rootDir, { recursive: true, force: true }); }
});
it('refuses a remote runtime smoke test before probing programs', async () => {
  const { runHermesRuntimeBackendSmoke } = await import('../../src/agent/hermes-runtime-backends.js');
  launch.mockReturnValue({ status: 0, stdout: 'sample', stderr: '' } as never);
  expect(runHermesRuntimeBackendSmoke({ backendId: 'ssh', allowRemoteSmoke: true, env: { SSH_HOST: 'sample' } }))
    .toMatchObject({ status: 'blocked', output: expect.stringContaining('Local-only') });
  expect(launch).not.toHaveBeenCalled();
});

it.each(['pull', 'fetch', 'clone', 'ls-remote'])('checks Git %s with global options in both forms', verb => {
  expect(() => withGitSafety(['-C', '.', verb], [])).toThrow('Local-only mode refuses Git downloads');
  expect(() => safeGitCommand(`git -C "." ${verb}`)).toThrow('Local-only mode refuses Git downloads');
  expect(launch).not.toHaveBeenCalled();
});

it('refuses storyboard downloads before locating or running yt-dlp', async () => {
  const { sampleYoutubeStoryboardFrames } = await import('../../src/tools/video/youtube-storyboard.js');
  const result = await sampleYoutubeStoryboardFrames('https://outside.invalid/video', '.', { which: launch, spawn: launch });
  expect(result).toEqual({ error: 'Local-only mode refuses yt-dlp downloads' });
  expect(launch).not.toHaveBeenCalled();
});

it('reports an unavailable Kubernetes cluster without launching kubectl', async () => {
  const { KubernetesTool } = await import('../../src/tools/kubernetes-tool.js');
  expect(await new KubernetesTool().isKubectlAvailable()).toBe(false);
  expect(launch).not.toHaveBeenCalled();
});

it.each(['push', 'pull', 'apply', 'port-forward'])('returns a public tool failure for %s', async action => {
  const { ConfirmationService } = await import('../../src/utils/confirmation-service.js');
  const { DockerTool } = await import('../../src/tools/docker-tool.js');
  const { KubernetesTool } = await import('../../src/tools/kubernetes-tool.js');
  const confirm = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
  try {
    const result = action === 'port-forward' ? await new KubernetesTool().portForward('pods', 'sample', 8000, 8000)
      : action === 'apply' ? await new KubernetesTool().apply('sample')
      : action === 'push' ? await new DockerTool().push('sample') : await new DockerTool().pull('sample');
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Local-only mode refuses') });
    expect(launch).not.toHaveBeenCalled();
  } finally { confirm.mockRestore(); }
});

it('refuses GitTool.pull before any repository subprocess', async () => {
  const { GitTool } = await import('../../src/tools/git-tool.js');
  expect(await new GitTool().pull()).toMatchObject({ success: false, error: 'Local-only mode refuses Git downloads' });
  expect(launch).not.toHaveBeenCalled();
});
