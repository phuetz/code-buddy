/**
 * `checkCrashRecovery(cwd)` ignored `cwd`: the recovery directory is global
 * (~/.codebuddy/recovery), so a crash in project A was offered, and the CLI
 * auto-resumed it (switching the agent to A's working directory) when the
 * user started `buddy` in an unrelated project B within the hour.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('crash recovery is scoped to the crashed project', () => {
  let home: string;
  let projectA: string;
  let projectB: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-recovery-home-'));
    projectA = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-recovery-a-'));
    projectB = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-recovery-b-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.resetModules();
    const dir = path.join(home, '.codebuddy', 'recovery');
    fs.mkdirSync(dir, { recursive: true });
    const crashFile = path.join(dir, 'crash_1_abc.json');
    fs.writeFileSync(crashFile, JSON.stringify({
      timestamp: new Date().toISOString(),
      sessionId: 'session_aaa_projA',
      workingDirectory: projectA,
      lastMessages: [{ role: 'user', content: 'refactor A' }],
    }));
    fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({
      sessionId: 'session_aaa_projA',
      timestamp: new Date().toISOString(),
      recoveryFilePath: crashFile,
      reason: 'uncaught',
      resumable: true,
    }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    for (const dir of [home, projectA, projectB]) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not offer project A crash when started in project B', async () => {
    const { checkCrashRecovery } = await import('../../src/errors/crash-recovery.js');
    expect(await checkCrashRecovery(projectB)).toBeNull();
  });

  it('still offers it in the crashed project (witness)', async () => {
    const { checkCrashRecovery } = await import('../../src/errors/crash-recovery.js');
    expect((await checkCrashRecovery(projectA))?.sessionId).toBe('session_aaa_projA');
  });
});
