import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setSandboxCapabilityProbe } from '../../../src/sandbox/os-sandbox.js';
import { evaluateShellExecution } from '../../../src/tools/bash/execution-policy.js';
import { explainShellCommand } from '../../../src/tools/bash/dry-run.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../../src/security/permission-modes.js';

afterEach(() => {
  setSandboxCapabilityProbe(null);
  vi.unstubAllEnvs();
  resetPermissionModeManager();
});

describe('dry-run explicit escalation approval', () => {
  it.each(['auto-confirm', 'bypassPermissions', 'dontAsk'] as const)('requires approval despite %s', async (mode) => {
    if (mode === 'auto-confirm') vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'true');
    else getPermissionModeManager().setMode(mode);
    const result = await explainShellCommand('sudo id', process.cwd());
    expect(result.outcome).toBe('needs-approval');
    expect(result.decidedBy).toBe('execution-policy');
    expect(result.notes.join(' ')).toContain('refused');
    expect(result.notes.join(' ')).not.toContain('approves this exact command');
  });
});

describe('dry-run matches execution gates', () => {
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
      action: 'sandbox', sensitiveCommand: true,
    });
    expect((await explainShellCommand(command, process.cwd())).outcome).toBe('needs-approval');
  });
});

it('previews the imported-script gate without approving or running the script', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-import-'));
  const skill = path.join(root, 'imported-fixture');
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: imported-fixture\nscriptsUnverified: true\n---\nFixture');
  const script = path.join(skill, 'run.sh');
  fs.writeFileSync(script, '#!/bin/sh\necho fixture\n');
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
  setSandboxCapabilityProbe(() => ({ landlock: true, bubblewrap: false, seatbelt: false, docker: false, recommended: 'landlock' }));
  try {
    const result = await explainShellCommand(`bash "${script}"`, root);
    expect(result.outcome).toBe('needs-approval');
    expect(result.decidedBy).toBe('imported-skill');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
