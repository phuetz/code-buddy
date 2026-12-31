/**
 * L'essai à blanc annonce la même décision que l'exécution : cd en mode plan,
 * bac absent, script de skill importé, commande qui nomme un secret.
 */
import { requireBashGrammar } from '../../helpers/require-bash-grammar.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { explainShellCommand } from '../../../src/tools/bash/dry-run.js';
import { BashTool } from '../../../src/tools/bash/bash-tool.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../../src/security/permission-modes.js';
import { clearCapabilitiesCache, detectCapabilities, setSandboxCapabilityProbe } from '../../../src/sandbox/os-sandbox.js';
import { ConfirmationService } from '../../../src/utils/confirmation-service.js';
import { importSkills } from '../../../src/skills/skill-importer.js';
import { SECRET_OR_DEPLOYMENT_APPROVAL_REASON } from '../../../src/security/policy-engine.js';
import { createUserDataScope, USER_DATA_REFUSAL, withUserDataScope } from '../../../src/security/user-data-scope.js';
import { removeTestDir } from '../../helpers/tmp.js';
import { approveUnknownForms } from '../../helpers/unknown-form-approval.js';

beforeAll(requireBashGrammar);

const originalPath = process.env.PATH;

const disposables: string[] = [];

function remember(dir: string): string {
  disposables.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  setSandboxCapabilityProbe(null);
  delete process.env.CODEBUDDY_IMPORTED_SKILL_ROOTS;
  delete process.env.CODEBUDDY_AUTO_CONFIRM;
  resetPermissionModeManager();
  const service = ConfirmationService.getInstance();
  service.setInteractiveBridge(null);
  service.resetSession();
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  delete process.env.CODEBUDDY_SANDBOX_BACKEND;
  delete process.env.CODEBUDDY_SSH_HOST;
  clearCapabilitiesCache();
  for (const dir of disposables.splice(0)) removeTestDir(dir);
});

describe('dry-run matches execution', () => {
  it('blocks a bare cd in plan mode, including a direct tool call', async () => {
    const workspace = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'dry-cd-')));
    getPermissionModeManager().setMode('plan');
    const explained = await explainShellCommand('cd ..', workspace);
    const tool = new BashTool();
    const before = tool.getCurrentDirectory();
    const executed = await tool.execute('cd ..', 5_000, workspace);
    console.log(`ASSERT cd-plan explain=${explained.outcome} execute=${executed.success} moved=${tool.getCurrentDirectory() !== before} error=${JSON.stringify(executed.error ?? '')}`);
    expect(explained.outcome).toBe('blocked');
    expect(executed.success).toBe(false);
    expect(tool.getCurrentDirectory()).toBe(before);
  }, 60_000);

  it('asks when the workspace sandbox probe reports none', async () => {
    setSandboxCapabilityProbe(async () => ({
      landlock: false,
      bubblewrap: false,
      seatbelt: false,
      docker: false,
      recommended: 'none',
    }));
    const cwd = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'dry-none-')));
    const plain = await explainShellCommand('echo ok', cwd);
    const redirected = await explainShellCommand(`echo ok > ${path.join(cwd, 'out.txt')}`, cwd);
    console.log(`ASSERT sandbox-none plain=${plain.outcome} redirected=${redirected.outcome}`);
    expect(plain.outcome).toBe('needs-approval');
    expect(redirected.outcome).toBe('needs-approval');
    expect(fs.existsSync(path.join(cwd, 'out.txt'))).toBe(false);
  }, 60_000);

  it('asks before an imported skill script instead of announcing a silent sandbox', async () => {
    const workspace = remember(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dry-skill-'))));
    const source = remember(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dry-skill-src-'))));
    const skillsRoot = path.join(workspace, 'skills');
    fs.mkdirSync(skillsRoot);
    const skillDir = path.join(source, 'cat', 'probe');
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: probe\ndescription: Probe\n---\nHello\n');
    fs.writeFileSync(path.join(skillDir, 'scripts', 'run.sh'), 'printf QA_SKILL\\n');
    process.env.CODEBUDDY_IMPORTED_SKILL_ROOTS = skillsRoot;
    const report = await importSkills(source, { destRoot: skillsRoot, source: 'src1' });
    expect(report.imported.map((item) => item.name)).toEqual(['imported-probe']);
    const script = path.join(skillsRoot, 'imported-probe', 'scripts', 'run.sh');
    const explained = await explainShellCommand(`bash ${script}`, workspace);
    const executed = await new BashTool().execute(`bash ${JSON.stringify(script)}`, 15_000, workspace);
    console.log(`ASSERT imported-skill explain=${explained.outcome} execute=${executed.success} error=${JSON.stringify(executed.error ?? '').slice(0, 180)}`);
    expect(explained.outcome).toBe('needs-approval');
    expect(executed.success).toBe(false);
  }, 60_000);

  it('asks before sandboxing a command that names a secret', async () => {
    const cwd = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'dry-secret-')));
    const command = `node -e "console.log('secret')"`;
    const explained = await explainShellCommand(command, cwd);
    const echoSecret = await explainShellCommand('echo secret', cwd);
    const tool = new BashTool();
    const executed = await tool.execute(command, 20_000, cwd);
    const streamed = tool.executeStreaming(command, 20_000, cwd);
    let streamResult: { success: boolean; output?: string; error?: string } | undefined;
    const chunks: string[] = [];
    while (true) {
      const next = await streamed.next();
      if (next.done) {
        streamResult = next.value;
        break;
      }
      chunks.push(String(next.value));
    }
    const printed = `${executed.output ?? ''}\n${streamResult?.output ?? ''}\n${chunks.join('')}`;
    console.log(`ASSERT secret explain=${explained.outcome} execute=${executed.success} stream=${streamResult?.success} printed=${JSON.stringify(printed).slice(0, 180)}`);
    expect(explained.outcome).toBe('needs-approval');
    expect(explained.reason).toBe(SECRET_OR_DEPLOYMENT_APPROVAL_REASON);
    expect(echoSecret).toMatchObject({ outcome: 'needs-approval', reason: SECRET_OR_DEPLOYMENT_APPROVAL_REASON });
    expect(executed.success).toBe(false);
    expect(streamResult?.success).toBe(false);
    expect(printed).not.toContain('secret');
  }, 60_000);

  it('shows the secret in the preview of a refusal that protects data', async () => {
    const cwd = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'dry-protected-')));
    fs.writeFileSync(path.join(cwd, 'courses.txt'), 'pain\n');
    const command = `node -e "console.log('secret')"`;
    const scope = createUserDataScope(cwd, 'Ajoute dans liste.mjs une commande ajouter lait et un test temporaire.');
    const [preview, plain, executed] = await withUserDataScope(scope, () => Promise.all([
      explainShellCommand(command, cwd), explainShellCommand('node -e "1"', cwd), new BashTool().execute(command, 5_000, cwd),
    ]));
    expect(preview).toMatchObject({ outcome: 'blocked', reason: USER_DATA_REFUSAL });
    expect(preview.notes).toContain(SECRET_OR_DEPLOYMENT_APPROVAL_REASON);
    expect(plain).toMatchObject({ outcome: 'blocked', reason: USER_DATA_REFUSAL });
    expect(plain.notes).not.toContain(SECRET_OR_DEPLOYMENT_APPROVAL_REASON);
    expect(executed).toMatchObject({ success: false, error: USER_DATA_REFUSAL });
  }, 60_000);

  /** Without Git the preview is refused first, like the execution (it says what the execution will do). */
  function keepGitOnly(): string {
    // Junction 09d47b62b59 × base 2.3.1: without Git on PATH the tracked-secret
    // guard fails closed first (GIT_INVENTORY_UNVERIFIED). Keep Git alone on PATH
    // so the host probe still finds no bwrap, firejail or Docker.
    const gitPath = (originalPath ?? '').split(path.delimiter)
      .map((dir) => path.join(dir, process.platform === 'win32' ? 'git.exe' : 'git'))
      .find((candidate) => fs.existsSync(candidate));
    const gitOnly = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'dry-host-git-only-')));
    if (!gitPath) throw new Error('Git is required for the sandbox availability probe');
    if (process.platform !== 'win32') {
      const target = path.join(gitOnly, path.basename(gitPath));
      try {
        fs.symlinkSync(fs.realpathSync(gitPath), target);
      } catch {
        fs.linkSync(fs.realpathSync(gitPath), target); // Windows without symlink privilege
      }
    }
    // Git for Windows resolves its installation relative to its launcher.
    process.env.PATH = process.platform === 'win32' ? path.dirname(gitPath) : gitOnly;
    return gitPath;
  }

  it('announces a missing sandbox from the host probe, without the test seam', async () => {
    const gitPath = keepGitOnly();
    clearCapabilitiesCache();
    const cwd = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'dry-host-none-')));
    // Fixture hermétique (22/11) : si un dépôt Git englobe le TMPDIR, la garde des secrets suivis
    // l'inspecterait et refuserait le Git de gitOnly, situé dans ce dépôt (GIT_INVENTORY_UNVERIFIED).
    // Le dossier de travail porte donc son propre dépôt, vide.
    execFileSync(fs.realpathSync(gitPath), ['init', '-q'], { cwd, stdio: 'ignore' });
    const explained = await explainShellCommand('echo ok', cwd);
    const executed = await new BashTool().execute('echo ok', 5_000, cwd);
    console.log(`ASSERT host-none explain=${explained.outcome} decidedBy=${explained.decidedBy} reason=${JSON.stringify(explained.reason)} execute=${executed.success} error=${JSON.stringify(executed.error ?? '').slice(0, 180)}`);
    expect(explained.outcome).toBe('needs-approval');
    expect(explained.decidedBy).toBe('sandbox-availability');
    expect(explained.reason).toBe('No native or Docker workspace sandbox is available');
    expect(executed.success).toBe(false);
    expect(executed.error ?? '').toContain('No native or Docker workspace sandbox is available');
  }, 60_000);

  it('keeps a sandboxed announcement when SSH is the requested backend and no native probe is installed', async () => {
    keepGitOnly();
    process.env.CODEBUDDY_SANDBOX_BACKEND = 'ssh';
    process.env.CODEBUDDY_SSH_HOST = 'qa-host';
    clearCapabilitiesCache();
    const cwd = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'dry-ssh-')));
    execFileSync('git', ['init', '-q'], { cwd, stdio: 'ignore' });
    const explained = await explainShellCommand('echo ok', cwd);
    console.log(`ASSERT ssh-backend explain=${explained.outcome} decidedBy=${explained.decidedBy} reason=${JSON.stringify(explained.reason)}`);
    expect(explained.outcome).toBe('sandboxed');
  }, 60_000);

  it('does not demand approval for ordinary commands that only share a keyword', async () => {
    const parent = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'ordinary-')));
    const cwd = path.join(parent, 'token-ws');
    fs.mkdirSync(cwd);
    const commands = [
      'git status tests/security/token-counter.test.ts',
      'node -v',
    ];
    // Inline code and a program of the project are forms that ask for a local decision
    // (docs/securite/commandes.md): the reason is the form, never the keyword.
    for (const command of ['node -e "console.log(Object.keys({a:1}).length)"', 'python3 -c "print(\'reproduce\')"',
      'cargo build --release',
      './node_modules/.bin/vitest run tests/security/token-counter.test.ts']) {
      const explained = await explainShellCommand(command, cwd);
      expect(explained).toMatchObject({ outcome: 'needs-approval', decidedBy: 'static-validator' });
      expect(explained.reason).not.toBe(SECRET_OR_DEPLOYMENT_APPROVAL_REASON);
    }
    const hasSandbox = (await detectCapabilities()).recommended !== 'none';
    for (const command of commands) {
      const explained = await explainShellCommand(command, cwd);
      console.log(`ASSERT ordinary outcome=${explained.outcome} decidedBy=${explained.decidedBy} reason=${JSON.stringify(explained.reason)} command=${command}`);
      expect(explained.outcome).toBe(hasSandbox ? 'sandboxed' : 'needs-approval');
      if (!hasSandbox) expect(explained.decidedBy).toBe('sandbox-availability');
      expect(explained.reason).not.toBe(SECRET_OR_DEPLOYMENT_APPROVAL_REASON);
    }
    approveUnknownForms();
    const tool = new BashTool();
    const keys = await tool.execute('node -e "console.log(Object.keys({a:1}).length)"', 20_000, cwd);
    const version = await tool.execute('node -v', 20_000, cwd);
    console.log(`ASSERT ordinary-exec keys=${keys.success} out=${JSON.stringify(keys.output ?? '').slice(0, 80)} version=${version.success} error=${JSON.stringify(keys.error ?? version.error ?? '').slice(0, 160)}`);
    if (!hasSandbox) {
      expect(keys.success).toBe(false);
      expect(version.success).toBe(false);
      return;
    }
    expect(keys.success).toBe(true);
    expect(keys.output ?? '').toContain('1');
    expect(version.success).toBe(true);
  }, 60_000);
});
