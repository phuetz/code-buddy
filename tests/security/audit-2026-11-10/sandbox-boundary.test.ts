import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSandboxBoundaryFailure } from '../../../src/tools/bash/execution-policy.js';
import { BashTool } from '../../../src/tools/bash/bash-tool.js';
import { OSSandbox, setSandboxCapabilityProbe } from '../../../src/sandbox/os-sandbox.js';
import { ConfirmationService } from '../../../src/utils/confirmation-service.js';
import { TOOL_GROUPS } from '../../../src/security/tool-policy/tool-groups.js';
import { initializeGitFixture } from '../../helpers/git-fixture.js';

let fixture: string;
let previousCwd: string;

beforeEach(() => {
  previousCwd = process.cwd();
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-boundary-'));
  initializeGitFixture(fixture);
  process.chdir(fixture);
});

afterEach(() => {
  process.chdir(previousCwd);
  fs.rmSync(fixture, { recursive: true, force: true });
  setSandboxCapabilityProbe(null);
  vi.restoreAllMocks();
});

describe('audit 10 novembre — sortie du bac', () => {
  it('BL-10 : une application ne provoque pas une escalade en imprimant un refus sur stdout', () => {
    const result = { exitCode: 1, stderr: '', stdout: 'Permission denied', duration: 1, timedOut: false, backend: 'bubblewrap' as const, sandboxed: true };
    expect(isSandboxBoundaryFailure(result)).toBe(false);
    expect(isSandboxBoundaryFailure({ ...result, stdout: '', stderr: 'Permission denied' })).toBe(true);
    expect(isSandboxBoundaryFailure({ ...result, exitCode: 0 })).toBe(false);
    expect(isSandboxBoundaryFailure({ ...result, exitCode: 2, stderr: 'sh: cannot create file: Read-only file system' })).toBe(true);
    expect(isSandboxBoundaryFailure({ ...result, exitCode: 2, stdout: 'Read-only file system' })).toBe(false);
  });

  it.each([1, 2])('BL-2/BL-10 : un refus de statut %i impose forcePrompt', async (exitCode) => {
    setSandboxCapabilityProbe(() => ({
      landlock: false, bubblewrap: true, seatbelt: false, docker: false, recommended: 'bubblewrap',
    }));
    const attempt = vi.spyOn(OSSandbox.prototype, 'execShellTracked').mockResolvedValue({
      exitCode, stdout: '', stderr: 'Read-only file system', duration: 1,
      timedOut: false, backend: 'bubblewrap', sandboxed: true,
    });
    const service = ConfirmationService.getInstance();
    const prompt = vi.spyOn(service, 'requestConfirmation').mockResolvedValue({ confirmed: false });
    const result = await new BashTool().execute('echo canary');
    expect(attempt).toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'Run command outside the workspace sandbox', forcePrompt: true,
    }), 'bash');
  });

  it('BL-5 : code_exec ne fait pas partie des outils sûrs', () => {
    expect(TOOL_GROUPS.code_exec ?? []).not.toContain('group:safe');
  });
});
