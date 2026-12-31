import * as execution from '../../../src/tools/bash/execution-policy.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setSandboxCapabilityProbe } from '../../../src/sandbox/os-sandbox.js';
import { evaluateShellExecution } from '../../../src/tools/bash/execution-policy.js';
import { findImportedScriptHits } from '../../../src/tools/bash/imported-skill-guard.js';
import { explainShellCommand } from '../../../src/tools/bash/dry-run.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../../src/security/permission-modes.js';
import { removeTestDir } from '../../helpers/tmp.js';

afterEach(() => {
  setSandboxCapabilityProbe(null);
  vi.unstubAllEnvs();
  resetPermissionModeManager();
});

describe('dry-run explicit escalation approval', () => {
  it.each(['auto-confirm', 'bypassPermissions', 'dontAsk'] as const)('requires approval despite %s', async (mode) => {
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', mode === 'auto-confirm' ? 'true' : undefined);
    if (mode !== 'auto-confirm') getPermissionModeManager().setMode(mode);
    expect(process.env.CODEBUDDY_AUTO_CONFIRM).toBe(mode === 'auto-confirm' ? 'true' : undefined);
    const result = await explainShellCommand('npm install', process.cwd());
    expect(result.permissionMode).toBe(mode === 'auto-confirm' ? 'default' : mode);
    expect(result.outcome).toBe('needs-approval');
    expect(result.decidedBy, result.reason).toBe('execution-policy');
    expect(result.execPolicyRule).toContain('builtin-pkg-managers');
    expect(result.steps.at(-1)).toMatchObject({ gate: 'execution-policy', verdict: 'ask' });
    expect(result.notes.join(' ')).toContain('refused');
    expect(result.notes.join(' ')).not.toContain('approves this exact command');
  });
});

describe('dry-run matches execution gates', () => {
  it('checks availability for the exact command in the preview', async () => {
    const probe = vi.spyOn(execution, 'workspaceSandboxIssue').mockResolvedValue({ available: false, unavailableBackend: true, reason: 'fixture backend' });
    try {
      expect(await explainShellCommand('echo fixture', process.cwd())).toMatchObject({
        outcome: 'needs-approval', decidedBy: 'sandbox-availability', reason: 'fixture backend',
      });
      expect(probe).toHaveBeenCalledWith('echo fixture', process.cwd());
    } finally { probe.mockRestore(); }
  });
  it.each(['if true; then echo fixture; fi', 'node -e "console.log(1)"'])(
    'reports a refused workspace before local review for %s', async command => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preview-review-')));
      const skills = path.join(root, 'skills');
      fs.mkdirSync(skills);
      vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', skills);
      setSandboxCapabilityProbe(() => ({ landlock: false, bubblewrap: false, seatbelt: false, docker: false, recommended: 'none' }));
      try {
        expect(await explainShellCommand(command, root)).toMatchObject({
          outcome: 'needs-approval', decidedBy: 'static-validator',
        });
        const preview = await explainShellCommand(command, skills, root);
        expect(preview).toMatchObject({
          outcome: 'blocked', decidedBy: 'sandbox-availability', reason: expect.stringMatching(/unsafe native sandbox project root/i),
        });
        expect(preview.steps.some(step => step.verdict === 'ask')).toBe(false);
      } finally { removeTestDir(root); }
    },
  );

  it.each(['if true; then echo fixture; fi', 'node -e "console.log(1)"'])(
    'refuses a workspace before any question in both executions for %s', async command => {
      const { BashTool } = await import('../../../src/tools/bash/bash-tool.js');
      const review = await import('../../../src/tools/bash/command-review.js');
      const imported = await import('../../../src/tools/bash/imported-skill-guard.js');
      const unknown = vi.spyOn(review, 'reviewUnknown').mockResolvedValue('refused');
      const scripts = vi.spyOn(imported, 'confirmImportedSkillScripts');
      const sensitive = vi.spyOn(execution, 'confirmSensitiveSandbox');
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'execution-review-')));
      const skills = path.join(root, 'skills');
      fs.mkdirSync(skills);
      vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', skills);
      setSandboxCapabilityProbe(() => ({ landlock: false, bubblewrap: false, seatbelt: false, docker: false, recommended: 'none' }));
      const tool = new BashTool();
      try {
        const preview = await explainShellCommand(command, skills, root);
        expect(preview.reason).toMatch(/unsafe native sandbox project root/i);
        const buffered = await tool.execute(command, 5000, skills);
        const stream = tool.executeStreaming(command, 5000, skills);
        let step = await stream.next();
        while (!step.done) step = await stream.next();
        for (const result of [buffered, step.value]) {
          expect.soft(result).toMatchObject({ success: false, error: preview.reason });
        }
        for (const prompt of [unknown, scripts, sensitive]) expect.soft(prompt).not.toHaveBeenCalled();
      } finally {
        tool.dispose();
        unknown.mockRestore();
        scripts.mockRestore();
        sensitive.mockRestore();
        removeTestDir(root);
      }
    },
  );

  it('refuses cd in plan mode before the directory shortcut', async () => {
    getPermissionModeManager().setMode('plan');
    expect((await explainShellCommand('cd ..', process.cwd())).outcome).toBe('blocked');
  });
  it('does not promise prompt-free execution without a sandbox backend', async () => {
    setSandboxCapabilityProbe(() => ({ landlock: false, bubblewrap: false, seatbelt: false, docker: false, recommended: 'none' }));
    expect((await explainShellCommand('echo fixture', process.cwd())).outcome).toBe('needs-approval');
  });
  it('honours PolicyEngine approval for sandbox-classified code', async () => {
    const command = `node -e "console.log('secret')"`;
    // Approval does not remove confinement: execution asks before entering the sandbox.
    expect(await evaluateShellExecution(command, process.cwd())).toMatchObject({
      action: 'ask', reviewOnly: true, sensitiveCommand: true,
    });
    expect(await explainShellCommand(command, process.cwd())).toMatchObject({ outcome: 'needs-approval', decidedBy: 'static-validator' });
  });
});

it('previews the imported-script gate without approving or running the script', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preview-import-')));
  // The skill root itself cannot be a sandbox workspace: the project contains it.
  const skill = path.join(root, 'skills', 'imported-fixture');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: imported-fixture\nscriptsUnverified: true\n---\nFixture');
  const script = path.join(skill, 'run.cjs');
  fs.writeFileSync(script, "require('node:fs').writeFileSync('ran.txt', 'ran');");
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', path.join(root, 'skills'));
  setSandboxCapabilityProbe(() => ({ landlock: true, bubblewrap: false, seatbelt: false, docker: false, recommended: 'landlock' }));
  try {
    const command = 'node skills/imported-fixture/run.cjs';
    expect(findImportedScriptHits(command, root)).toContainEqual(
      expect.objectContaining({ file: script, named: true, allowed: false }),
    );
    const result = await explainShellCommand(command, root);
    expect(result.outcome).toBe('needs-approval');
    expect(result.decidedBy, result.reason).toBe('imported-skill');
    expect(result.steps.at(-1)).toMatchObject({ gate: 'imported-skill', verdict: 'ask' });
    expect(fs.existsSync(path.join(root, 'ran.txt'))).toBe(false);
  } finally { removeTestDir(root); }
});

it('previews Git admission before invoking other gates', async () => {
  const admission = await import('../../../src/security/tracked-secret-shell.js');
  const guard = vi.spyOn(admission, 'trackedSecretShellRefusal').mockResolvedValue('TRACKED_SECRET');
  try {
    expect(await explainShellCommand('pwd', os.tmpdir())).toMatchObject({ outcome: 'blocked', reason: 'TRACKED_SECRET' });
    expect(guard).toHaveBeenCalledWith(os.tmpdir());
  } finally { guard.mockRestore(); }
});

it.each(['docker', 'ssh'])('previews protected data for %s', async backend => {
  const { withUserDataScope, USER_DATA_REFUSAL } = await import('../../../src/security/user-data-scope.js');
  if (backend === 'ssh') {
    vi.stubEnv('CODEBUDDY_SANDBOX_BACKEND', 'ssh');
    vi.stubEnv('CODEBUDDY_SSH_HOST', 'fixture');
  }
  setSandboxCapabilityProbe(() => ({ landlock: false, bubblewrap: false, seatbelt: false, docker: true, recommended: 'docker' }));
  await withUserDataScope({ root: process.cwd(), paths: ['fixture'] }, async () => {
    expect(await execution.workspaceSandboxUnavailableReason('git status')).toContain(USER_DATA_REFUSAL);
    expect(await explainShellCommand('git status', process.cwd())).toMatchObject({ outcome: 'blocked', reason: USER_DATA_REFUSAL });
  });
});

it('previews protected data as refused when an approval could not change the outcome', async () => {
  const { withUserDataScope, USER_DATA_REFUSAL } = await import('../../../src/security/user-data-scope.js');
  await withUserDataScope({ root: process.cwd(), paths: ['fixture'] }, async () => {
    // Host execution after an approval, then an engine without read-only mounts.
    expect(await explainShellCommand('sudo id', process.cwd())).toMatchObject({ outcome: 'blocked', decidedBy: 'execution-policy' });
    setSandboxCapabilityProbe(() => ({ landlock: false, bubblewrap: false, seatbelt: false, docker: true, recommended: 'docker' }));
    expect(await explainShellCommand('node -e "1"', process.cwd())).toMatchObject({ outcome: 'blocked', reason: USER_DATA_REFUSAL });
  });
});

it.skipIf(process.platform === 'win32')('previews the refusal of a folder that the sandbox cannot prepare', async () => {
  const { withUserDataScope, USER_DATA_REFUSAL } = await import('../../../src/security/user-data-scope.js');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preview-links-')));
  const data = path.join(root, 'data.txt');
  fs.writeFileSync(data, 'fixture');
  fs.linkSync(data, path.join(root, 'other-name.txt'));
  setSandboxCapabilityProbe(() => ({ landlock: true, bubblewrap: true, seatbelt: false, docker: false, recommended: 'bubblewrap' }));
  try {
    await withUserDataScope({ root, paths: [data] }, async () => {
      const preview = await explainShellCommand('git status', root);
      expect(preview).toMatchObject({ outcome: 'blocked', decidedBy: 'sandbox-availability' });
      expect(preview.reason).toContain(USER_DATA_REFUSAL);
      expect((await execution.executeInWorkspaceSandbox('git status', root, 5000)).reason).toBe(preview.reason);
    });
  } finally { removeTestDir(root); }
});

it.skipIf(process.platform === 'win32')('previews a refusal when directory alternatives exceed the limit', async () => {
  const command = Array.from({ length: 8 }, (_, i) => 'cd dir' + i).join('; ') + '; pwd';
  await expect(explainShellCommand(command, os.tmpdir())).resolves.toMatchObject({
    outcome: 'blocked', decidedBy: 'static-validator', reason: expect.stringMatching(/limits/),
  });
});

it('explains that a policy refusal stays inside the sandbox', async () => {
  setSandboxCapabilityProbe(() => ({ landlock: false, bubblewrap: false, seatbelt: true, docker: false, recommended: 'seatbelt' }));
  const preview = await explainShellCommand('echo fixture', process.cwd());
  expect(preview.outcome).toBe('sandboxed');
  expect(preview.notes.join(' ')).toContain('never offers a host retry');
});

it('blocks sandbox preparation refusals without offering the host', async () => {
  const { BashTool } = await import('../../../src/tools/bash/bash-tool.js');
  const { ConfirmationService } = await import('../../../src/utils/confirmation-service.js');
  const osSandbox = await import('../../../src/sandbox/os-sandbox.js');
  const refused = new Error('Workspace sandbox read access refused: fixture');
  vi.spyOn(osSandbox, 'createSandboxConfigForMode').mockRejectedValue(refused);
  vi.spyOn(osSandbox, 'createSandboxForMode').mockRejectedValue(refused);
  setSandboxCapabilityProbe(() => ({ landlock: true, bubblewrap: true, seatbelt: false, docker: false, recommended: 'bubblewrap' }));
  const question = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
  expect(await explainShellCommand('git status', process.cwd())).toMatchObject({ outcome: 'blocked', reason: refused.message });
  const tool = new BashTool();
  try { expect((await tool.execute('git status', 5000, process.cwd())).success).toBe(false); } finally { tool.dispose(); }
  expect(question).not.toHaveBeenCalled();
});
