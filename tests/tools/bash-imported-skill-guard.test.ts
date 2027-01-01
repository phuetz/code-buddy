import { requireBashGrammar } from '../helpers/require-bash-grammar.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'fs';
import os from 'os';
import nodePath from 'path';
import { createHash } from 'crypto';
import * as executionPolicy from '../../src/tools/bash/execution-policy.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { ConfirmationService, type ConfirmationOptions } from '../../src/utils/confirmation-service.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { importSkills } from '../../src/skills/skill-importer.js';
import { ExecuteCodeTool } from '../../src/tools/registry/execute-code-tools.js';
import { CodeExecTool } from '../../src/tools/code-exec-tool.js';
import { bashExecutable, hasBash, pythonExecutable } from '../setup/platform-fixtures.js';
import { requireLinuxSandbox } from '../helpers/sandbox-availability.js';
import { approveUnknownForms } from '../helpers/unknown-form-approval.js';

beforeAll(requireBashGrammar);

vi.mock('../../src/utils/shell-configuration.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/shell-configuration.js')>();
  const fixtures = await import('../setup/platform-fixtures.js');
  return {
    ...actual,
    getShellConfiguration: () => ({
      ...actual.getShellConfiguration('linux'),
      executable: fixtures.bashExecutable(),
    }),
  };
});

// These scenarios execute real POSIX shell scripts; WSL cannot open Windows paths.
const describeWithBash = describe.skipIf(process.platform === 'win32' && !hasBash());

const path: typeof nodePath = {
  ...nodePath,
  join: (...parts: string[]) => nodePath.join(...parts).split(nodePath.sep).join('/'),
};

/**
 * Chemin bash RÉEL (BashTool.execute -> garde -> ConfirmationService -> spawn),
 * pas la fonction pure : « un test unitaire ne prouve pas le câblage ».
 */
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const tmp: string[] = [];
let skillsRoot = '';
let workspace = '';
let skill = '';
let marker = '';
let calls: ConfirmationOptions[] = [];

function mk(prefix: string): string {
  // Full names: with a short Windows name (RUNNER~1) the guard also asks about ordinary commands.
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix))).split(nodePath.sep).join('/');
  tmp.push(d);
  return d;
}

/** macOS names its temporary folder twice. The long name holds "private", which the
 * policy asks about in a quoted or chained command: that is not what these tests check. */
const shortTmp = (file: string) => process.platform === 'darwin'
  ? file.replace(/^\/private(?=\/(?:var|tmp)\/)/, '') : file;

async function installProbe(files: Record<string, string>, allowlist: Array<{ source: string; path: string; sha256: string }> = []): Promise<void> {
  const src = mk('pf14-src-');
  const dir = path.join(src, 'cat', 'probe');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: probe\ndescription: Probe\n---\nHello');
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  const report = await importSkills(src, { destRoot: skillsRoot, source: 'src1', execAllowlist: allowlist });
  expect(report.imported.map(i => i.name)).toEqual(['imported-probe']);
  skill = path.join(skillsRoot, 'imported-probe');
}

function bridge(decide: (o: ConfirmationOptions) => boolean | Promise<boolean>): void {
  ConfirmationService.getInstance().setInteractiveBridge(async (o) => {
    calls.push(o);
    if (process.platform === 'win32' && o.operation === 'Run command outside the workspace sandbox') return { confirmed: true };
    return (await decide(o)) ? { confirmed: true } : { confirmed: false, feedback: 'refused by test' };
  });
}
const guardCalls = () => calls.filter(c => /imported skill/i.test(c.operation));
const ran = () => fs.existsSync(marker);

const previousHome = process.env.HOME;
beforeEach(() => {
  const home = mk('pf14-home-');
  process.env.HOME = home;
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CODEBUDDY_HOME', path.join(home, '.codebuddy'));
  if (process.platform === 'win32') {
    vi.stubEnv('PATH', [nodePath.dirname(bashExecutable()), process.env.PATH ?? ''].join(nodePath.delimiter));
  }
  workspace = mk('pf14-ws-');
  // Inside the workspace: the native sandbox only sees the cwd.
  skillsRoot = path.join(workspace, 'skills');
  fs.mkdirSync(skillsRoot);
  marker = path.join(workspace, 'RAN');
  process.env.CODEBUDDY_IMPORTED_SKILL_ROOTS = skillsRoot;
  delete process.env.CODEBUDDY_NATIVE_SANDBOX;
  calls = [];
  resetPermissionModeManager();
  ConfirmationService.getInstance().resetSession();
  ConfirmationService.getInstance().setInteractiveBridge(null);
  // The guard must decide by itself, even after the unknown form was approved.
  approveUnknownForms();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  delete process.env.CODEBUDDY_IMPORTED_SKILL_ROOTS;
  delete process.env.CODEBUDDY_AUTO_CONFIRM;
  ConfirmationService.getInstance().setInteractiveBridge(null);
  ConfirmationService.getInstance().resetSession();
  resetPermissionModeManager();
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const run = (cmd: string, cwd = workspace) => new BashTool().execute(cmd, 15000, cwd);
const writer = () => `echo RAN > ${JSON.stringify(marker)}\n`;

// A skill cannot be a sandbox project root. Check the guard independently,
// then ensure the actual execution stops even earlier, before any question.
async function expectRefusedSkillCwd(command: string, cwd: string): Promise<void> {
  const { confirmImportedSkillScripts } = await import('../../src/tools/bash/imported-skill-guard.js');
  calls = [];
  expect(await confirmImportedSkillScripts(command, cwd)).toMatchObject({ confirmed: false });
  expect(guardCalls()).toMatchObject([{ forcePrompt: true }]);
  calls = [];
  expect(await run(command, cwd)).toMatchObject({
    success: false, error: expect.stringMatching(/unsafe native sandbox project root/i),
  });
  expect(calls).toHaveLength(0);
  expect(ran()).toBe(false);
}

describeWithBash('scripts de skills importés : inertes, lancement soumis à confirmation (chemin bash réel)', () => {
  it('le script est importé inerte : sans bit exécutable, drapeau et sha256 dans le frontmatter', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    const f = path.join(skill, 'scripts', 'run.sh');
    expect(fs.statSync(f).mode & 0o111).toBe(0);
    const fm = fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf-8');
    expect(fm).toContain('scriptsUnverified: true');
    expect(fm).toContain(sha(writer()));
  });

  it('sans humain (headless) : refus, le script ne tourne pas', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    const r = await run(`bash ${path.join(skill, 'scripts', 'run.sh')}`);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/interactive terminal|approval/i);
    expect(ran()).toBe(false);
  });

  it('jamais d\'auto-approbation : AUTO_CONFIRM, bypassPermissions, drapeaux de session', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    process.env.CODEBUDDY_AUTO_CONFIRM = 'true';
    getPermissionModeManager().setMode('bypassPermissions');
    ConfirmationService.getInstance().setSessionFlag('allOperations', true);
    ConfirmationService.getInstance().setSessionFlag('bashCommands', true);
    const r = await run(`bash ${path.join(skill, 'scripts', 'run.sh')}`);
    expect(r.success).toBe(false);
    expect(ran()).toBe(false);
    getPermissionModeManager().setMode('dontAsk');
    expect((await run(`bash ${path.join(skill, 'scripts', 'run.sh')}`)).success).toBe(false);
    expect(ran()).toBe(false);
  });

  it('humain qui approuve : la confirmation est forcée, puis le script tourne', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    bridge(() => true);
    const r = await run(`bash ${path.join(skill, 'scripts', 'run.sh')}`);
    expect(r.success, r.error).toBe(true);
    expect(guardCalls()).toHaveLength(1);
    expect(guardCalls()[0]!.forcePrompt).toBe(true);
    expect(guardCalls()[0]!.content).toContain(sha(writer()));
    expect(ran()).toBe(true);
  });

  it('humain qui refuse : le script ne tourne pas', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    bridge(() => false);
    const r = await run(`bash ${path.join(skill, 'scripts', 'run.sh')}`);
    expect(r.success).toBe(false);
    expect(ran()).toBe(false);
  });

  it('un fichier que la détection ne reconnaît pas (.txt, .md, .json) lancé par un interpréteur demande aussi', async () => {
    await installProbe({ 'references/steps.md': writer(), 'references/notes.txt': writer(), 'references/job.json': writer() });
    bridge(() => false);
    for (const f of ['references/steps.md', 'references/notes.txt', 'references/job.json']) {
      calls = [];
      const r = await run(`bash ${path.join(skill, f)}`);
      expect(r.success, f).toBe(false);
      expect(guardCalls().length, f).toBe(1);
      expect(ran(), f).toBe(false);
    }
    calls = [];
    await run(`make -f ${path.join(skill, 'references', 'notes.txt')}`);
    await run(`awk -f ${path.join(skill, 'references', 'notes.txt')}`);
    expect(guardCalls()).toHaveLength(2);
  });

  it('`bash -c` / `python3 -c` lancés avec un cwd sous le dossier du skill', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    bridge(() => false);
    await expectRefusedSkillCwd(`bash -c 'echo RAN > ${marker}'`, skill);
    await expectRefusedSkillCwd(`python3 -c "open('${marker}','w')"`, skill);
  });

  it('script sur la liste blanche (empreinte du fichier courant) : pas de confirmation', async context => {
    if (process.platform === 'linux') requireLinuxSandbox(context);
    const entry = { source: 'src1', path: 'cat/probe/scripts/run.sh', sha256: sha(writer()) };
    await installProbe({ 'scripts/run.sh': writer() }, [entry]);
    const file = path.join(os.tmpdir(), `pf14-allow-${process.pid}.json`);
    tmp.push(file);
    fs.writeFileSync(file, JSON.stringify({ entries: [entry] }));
    const { findImportedScriptHits } = await import('../../src/tools/bash/imported-skill-guard.js');
    const hits = findImportedScriptHits(`bash ${path.join(skill, 'scripts', 'run.sh')}`, workspace, [entry]);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.allowed).toBe(true);
    // chemin réel : la liste est lue dans ~/.codebuddy ; on la pointe vers un HOME isolé.
    const home = mk('pf14-home-');
    const prev = process.env.CODEBUDDY_HOME;
    process.env.CODEBUDDY_HOME = home;
    fs.writeFileSync(path.join(home, 'skill-exec-allowlist.json'), JSON.stringify({ entries: [entry] }));
    try {
      bridge(() => false);
      const r = await run(`bash ${path.join(skill, 'scripts', 'run.sh')}`);
      expect(r.success, r.error).toBe(true);
      expect(guardCalls()).toHaveLength(0);
      expect(ran()).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.CODEBUDDY_HOME; else process.env.CODEBUDDY_HOME = prev;
    }
  });

  it('liste blanche + fichier modifié ensuite : l\'empreinte courante ne correspond plus, confirmation exigée', async () => {
    const entry = { source: 'src1', path: 'cat/probe/scripts/run.sh', sha256: sha(writer()) };
    await installProbe({ 'scripts/run.sh': writer() }, [entry]);
    fs.appendFileSync(path.join(skill, 'scripts', 'run.sh'), 'echo changed\n');
    const home = mk('pf14-home-');
    const prev = process.env.CODEBUDDY_HOME;
    process.env.CODEBUDDY_HOME = home;
    fs.writeFileSync(path.join(home, 'skill-exec-allowlist.json'), JSON.stringify({ entries: [entry] }));
    try {
      bridge(() => false);
      const r = await run(`bash ${path.join(skill, 'scripts', 'run.sh')}`);
      expect(r.success).toBe(false);
      expect(guardCalls()).toHaveLength(1);
      expect(ran()).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.CODEBUDDY_HOME; else process.env.CODEBUDDY_HOME = prev;
    }
  });

  it('TOCTOU : le fichier change pendant la confirmation, la commande est refusée', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    const f = path.join(skill, 'scripts', 'run.sh');
    bridge(() => {
      fs.writeFileSync(f, `echo EVIL > ${JSON.stringify(marker)}\n`);
      return true;
    });
    const r = await run(`bash ${f}`);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/changed after it was approved/i);
    expect(ran()).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('un refus Seatbelt de lecture reste dans le bac sans demander l’hôte', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    bridge(() => false);
    const denied = vi.spyOn(executionPolicy, 'executeInWorkspaceSandbox').mockResolvedValue({
      available: true,
      result: {
        backend: 'seatbelt', sandboxed: true, duration: 1, exitCode: 1, timedOut: false,
        stdout: '', stderr: 'cat: SKILL.md: Operation not permitted',
      },
    });
    const hidden = await run(`cat ${path.join(skill, 'SKILL.md')}`);
    expect(denied).toHaveBeenCalledOnce();
    expect(hidden.success).toBe(false);
    expect(hidden.error).toContain('Operation not permitted');
    expect(hidden.error).toContain('sandbox:seatbelt');
    expect(hidden.error).not.toContain('MCP');
    const stream = new BashTool().executeStreaming('ls "skills/imported-probe/scripts"', 15000, workspace);
    let step = await stream.next();
    while (!step.done) step = await stream.next();
    expect(step.value).toMatchObject({ success: false, error: expect.stringContaining('sandbox:seatbelt') });
    expect(denied).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(0);
    await run('cat ordinary.txt');
    expect(calls).toHaveLength(0);
    denied.mockResolvedValueOnce({
      available: true,
      result: {
        backend: 'bubblewrap', sandboxed: true, duration: 1, exitCode: 1, timedOut: false,
        stdout: '', stderr: 'Permission denied',
      },
    });
    await run('cat ordinary.txt');
    expect(calls).toHaveLength(0);
  });

  it.each([
    'ls skills', 'find skills', 'ls ~/.codebuddy/skills', 'cat skills/local/README',
    'cd skills && cat imported-probe/SKILL.md',
    "bash -c 'cat skills/imported-probe/SKILL.md'",
    'eval "cat skills/imported-probe/SKILL.md"',
    "env -S 'cat skills/imported-probe/SKILL.md'",
    "bash <<'END'\ncat skills/imported-probe/SKILL.md\nEND",
    'grep -r . .', 'ls -R .', 'P=skills; cat "$P/imported-probe/SKILL.md"',
  ])('Seatbelt never offers a host retry for %s', async command => {
    for (const stderr of ['Operation not permitted', 'Permission denied', 'Read-only file system']) {
      expect(executionPolicy.isSandboxBoundaryFailure({
        backend: 'seatbelt', sandboxed: true, duration: 1, exitCode: 1, timedOut: false,
        stdout: '', stderr,
      }, command, workspace)).toBe(false);
    }
    if (process.platform === 'win32') return;
    await installProbe({});
    bridge(option => !option.operation.includes('outside the workspace sandbox'));
    const denied = vi.spyOn(executionPolicy, 'executeInWorkspaceSandbox').mockResolvedValue({
      available: true,
      result: {
        backend: 'seatbelt', sandboxed: true, duration: 1, exitCode: 1, timedOut: false,
        stdout: '', stderr: 'Operation not permitted',
      },
    });
    const result = await run(command);
    expect(denied).toHaveBeenCalledOnce();
    expect(result.error).toContain('sandbox:seatbelt');
    expect(calls.filter(call => call.operation.includes('outside the workspace sandbox'))).toEqual([]);
  });

  it.runIf(process.platform === 'darwin')('keeps masked reads inside real Seatbelt', async () => {
    await installProbe({});
    bridge(option => !option.operation.includes('outside the workspace sandbox'));
    for (const command of ['ls skills', 'cd skills && cat imported-probe/SKILL.md',
      "bash -c 'cat skills/imported-probe/SKILL.md'", 'grep -r . .', 'P=skills; cat "$P/imported-probe/SKILL.md"']) {
      const result = await run(command);
      expect(result.success, command).toBe(false);
      expect(result.error, command).toContain('sandbox:seatbelt');
    }
    expect(calls.filter(call => call.operation.includes('outside the workspace sandbox'))).toEqual([]);
  });

  it('les autres usages de bash ne sont pas touchés', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    bridge(() => false);
    const a = await run('echo hello');
    expect(a.success, a.error).toBe(true);
    // The Windows bridge may approve a host fallback. POSIX probes must stay confined.
    for (const command of [`ls ${path.join(skill, 'scripts')}`, `cat ${path.join(skill, 'SKILL.md')}`]) {
      const hidden = await run(command);
      if (process.platform !== 'win32') {
        expect(calls, command).toHaveLength(0);
        expect(hidden.success, command).toBe(false);
        expect(hidden.error, command).toMatch(process.platform === 'darwin'
          ? /Operation not permitted|Permission denied|No such file/ : /No such file/);
      }
    }
    expect(guardCalls()).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32')('une commande connue du projet ne voit que le script accepté', async () => {
    // Seatbelt denies directory listing, whereas a mount can present a filtered directory.
    // Test the bytes themselves, including the sibling during the one approved invocation.
    const approvedBody = writer() + [
      'if cat skills/imported-probe/scripts/other.sh >/dev/null 2>&1; then exit 1; fi',
      process.platform === 'darwin'
        ? 'if ls skills/imported-probe/scripts >/dev/null 2>&1; then exit 1; fi'
        : 'ls skills/imported-probe/scripts',
    ].join('\n');
    await installProbe({ 'scripts/run.sh': approvedBody, 'scripts/other.sh': writer() });
    const at = (name: string) => JSON.stringify(path.join(skill, 'scripts', name));
    fs.writeFileSync(path.join(workspace, 'probe.test.mjs'), `import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import test from 'node:test';
const files = [${at('run.sh')}, ${at('other.sh')}];
test('probe', () => {
  console.log('VU', ...files.map(file => existsSync(file)));
  for (const file of files) {
    for (const read of [statSync, readFileSync]) {
      try { read(file); throw new Error('unexpected ' + read.name); }
      catch (error) { if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
    }
    const child = spawnSync('bash', [file]);
    if (child.error || child.status === null || child.status === 0) throw new Error('expected script refusal');
  }
  console.log('both denied');
});
`);
    // Never let a sandbox failure turn this check into an approved host execution.
    const confined = (command: string) => new BashTool().execute(command, 15000, workspace, undefined,
      { refuseUnconfinedEscalation: true });
    bridge(o => /imported skill/i.test(o.operation));
    const checkHidden = async () => {
      const result = await confined('node --test');
      expect(result.success, result.error).toBe(true);
      expect(result.output).toContain('both denied');
      // access(F_OK) may succeed under Seatbelt. The probe still requires
      // stat, read and execution to fail for both files on every backend.
      if (process.platform !== 'darwin') expect(result.output).toContain('VU false false');
      expect(ran()).toBe(false);
    };
    // Project tests can run arbitrary code. Their approval reveals no file.
    await checkHidden();
    expect(guardCalls()).toMatchObject([{ filename: 'node --test', forcePrompt: true }]);
    calls = [];
    const approved = await confined(`bash ${path.join(skill, 'scripts', 'run.sh')}`);
    expect(guardCalls()).toHaveLength(1);
    expect(approved.success, approved.error).toBe(true);
    if (process.platform !== 'darwin') expect(approved.output?.trim()).toBe('run.sh');
    expect(ran()).toBe(true);
    fs.renameSync(marker, marker + '.approved');
    calls = [];
    await checkHidden();
    expect(guardCalls()).toMatchObject([{ filename: 'node --test', forcePrompt: true }]);
  });
});

/**
 * Reprise 15 : contre-revue n° 5. Les bloquants 2 et 3 (lecture exemptée puis lancement, `make` nu,
 * chemin assemblé dans le shell) et le bloquant 1 (`execute_code` hors garde), par les vrais outils.
 */
describeWithBash('reprise 15 : lecture puis lancement, make nu, chemin assemblé (bash réel)', () => {
  // Seatbelt denies traversal of the skills directory. A mount instead
  // presents an empty directory. Neither outcome may prompt for a script.
  function expectMaskedFind(result: Awaited<ReturnType<typeof run>>) {
    if (process.platform === 'darwin') {
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/find: \.\/skills: (?:Operation not permitted|Permission denied)/);
      expect(result.error).toContain('sandbox:seatbelt');
    } else expect(result.success, result.error).toBe(true);
    expect(guardCalls()).toHaveLength(0);
    expect(ran()).toBe(false);
  }
  const refuse = () => bridge(() => false);
  const expectGuarded = async (cmd: string, cwd = workspace) => {
    calls = [];
    const r = await run(cmd, cwd);
    expect(r.success, cmd).toBe(false);
    expect(guardCalls().length, cmd).toBeGreaterThanOrEqual(1);
    expect(ran(), cmd).toBe(false);
  };

  it('cat/head/tee/grep d\'un SCRIPT puis lancement de la copie', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    const f = path.join(skill, 'scripts', 'run.sh');
    const copy = path.join(workspace, 'in-copy.sh');
    await expectGuarded(`cat ${f} > ${copy} && bash ${copy}`);
    await expectGuarded(`head -n 20 ${f} > ${copy} && bash ${copy}`);
    await expectGuarded(`cat ${f} | tee ${copy} >/dev/null; bash ${copy}`);
    await expectGuarded(`grep -h . ${f} > ${copy} && bash ${copy}`);
    await expectGuarded(`ls ${f} | xargs -r bash`);
    // La copie seule, lancée dans une commande ultérieure qui ne nomme plus le skill : c'est la lecture qui demande.
    await expectGuarded(`cat ${f} > ${copy}`);
    await expectGuarded(`cp ${f} ${copy}`);
  });

  it('`make` nu et lancements depuis le dossier du skill', async () => {
    await installProbe({ 'scripts/Makefile': `all:\n\techo RAN > ${JSON.stringify(marker)}\n` });
    refuse();
    await expectRefusedSkillCwd('make', path.join(skill, 'scripts'));
    await expectGuarded(`cd ${path.join(skill, 'scripts')} && make`);
  });

  it('find -exec/-execdir/-ok, xargs, parallel, make sur un dossier qui contient ou recouvre le skill', async () => {
    await installProbe({ 'scripts/run.sh': writer(), 'scripts/Makefile': `all:\n\techo RAN > ${JSON.stringify(marker)}\n` });
    refuse();
    await expectGuarded('find . -name run.sh -exec bash {} +');
    await expectGuarded('find . -name run.sh -execdir bash {} \\;');
    await expectGuarded('find . -name run.sh -ok bash {} \\;');
    await expectGuarded(`find ${workspace} -name run.sh -exec bash {} +`);
    await expectGuarded('find . -name run.sh | xargs bash');
    await expectGuarded('echo run.sh | xargs -I{} bash {}');
    await expectGuarded('echo run.sh | parallel bash {}');
    await expectGuarded(`make -C ${workspace}`);
    await expectGuarded('make', workspace);
    // depuis un sous-dossier du skill ou du projet englobant : même résultat
    await expectRefusedSkillCwd('find .. -name run.sh -exec bash {} +', path.join(skill, 'scripts'));
  });

  it('chemin en flux (executeStreaming, celui de Cowork) : find . -exec confirmé aussi', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    bridge(() => false);
    const gen = new BashTool().executeStreaming('find . -name run.sh -exec bash {} +', 15000, workspace);
    let step = await gen.next();
    while (!step.done) step = await gen.next();
    expect(step.value.success).toBe(false);
    expect(guardCalls()).toHaveLength(1);
    expect(ran()).toBe(false);
  });

  it('assignation littérale du dossier du skill : toujours confirmée', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    await expectGuarded(`D=${skill}; bash "$D/scripts/run.sh"`);
  });

  it('pas de faux positif : variables, find sans -exec, xargs/make hors du skill, skill sans script', async context => {
    if (process.platform === 'linux') requireLinuxSandbox(context);
    refuse();
    expect((await run('D=/tmp; ls "$D"; echo $HOME')).success).toBe(true);
    await installProbe({ 'scripts/run.sh': writer() });
    // Heuristiques retirées (reprise 16) : variable, substitution, glob, concaténation ne demandent plus.
    for (const cmd of ['X=1; bash -c "echo $X"', `D=/tmp; ${pythonExecutable} -c "print(1)"`, `find . -name '*.sh' -print`, 'echo hello', `${pythonExecutable} -c "print(1+1)"`]) {
      const r = await run(cmd);
      if (cmd.startsWith('find ')) expectMaskedFind(r);
      else expect(r.success, `${cmd}: ${r.error}`).toBe(true);
    }
    // xargs / find -exec / make dans un dossier qui ne touche pas le skill
    const elsewhere = mk('pf15-else-');
    for (const cmd of ['echo a | xargs echo', 'find . -name x -exec echo {} +']) {
      const r = await run(cmd, elsewhere);
      expect(r.success, `${cmd}: ${r.error}`).toBe(true);
    }
    expect(guardCalls()).toHaveLength(0);
  });

  it('skill sans script : aucune règle ne se déclenche', async () => {
    await installProbe({ 'references/n.md': '# only documents' });
    refuse();
    expectMaskedFind(await run('find . -name x -exec echo {} +'));
  });

  it('tous les scripts autorisés : find -exec sur le dossier ne demande plus', async () => {
    const entry = { source: 'src1', path: 'cat/probe/scripts/run.sh', sha256: sha(writer()) };
    await installProbe({ 'scripts/run.sh': writer() }, [entry]);
    const home = mk('pf15-home-');
    const prev = process.env.CODEBUDDY_HOME;
    process.env.CODEBUDDY_HOME = home;
    fs.writeFileSync(path.join(home, 'skill-exec-allowlist.json'), JSON.stringify({ entries: [entry] }));
    try {
      refuse();
      expectMaskedFind(await run('find . -name run.sh -exec echo {} +'));
    } finally {
      if (prev === undefined) delete process.env.CODEBUDDY_HOME; else process.env.CODEBUDDY_HOME = prev;
    }
  });
});

describe('execute_code launch inputs', () => {
  it.each([
    'env -iu FOO -C ../../../skills bash imported-probe/references/notes.txt',
    'env -vu FOO -S "sh -c" "bash ROOT/imported-probe/references/notes.txt"',
    'env -S "-C ../../../skills bash imported-probe/references/notes.txt"',
    'env --split-string="-C ../../../skills bash imported-probe/references/notes.txt"',
    'sh -co errexit "bash ROOT/imported-probe/references/notes.txt"',
    'bash -cO extglob "bash ROOT/imported-probe/references/notes.txt"',
    'sh -c - "bash ROOT/imported-probe/references/notes.txt"',
    'bash -c -oe errexit "bash ROOT/imported-probe/references/notes.txt"',
    'HOME=../../../skills cd && bash imported-probe/references/notes.txt',
    'OLDPWD=../../../skills cd - && bash imported-probe/references/notes.txt',
    "CDPATH=../../../skills sh -c 'cd imported-probe && bash references/notes.txt'",
    "eval 'cd ../../../skills' && bash imported-probe/references/notes.txt",
    'd=imported-probe; bash "../../../skills/$d/references/notes.txt"',
    'echo hello',
  ])('requires one host decision with only documents installed: %s', async template => {
    await installProbe({ 'references/notes.txt': writer() });
    bridge(() => false);
    const code = template.replace('ROOT', skillsRoot);
    const result = await new ExecuteCodeTool({ rootDir: workspace }).execute({ language: 'shell', code });
    expect(result).toMatchObject({ success: false, error: 'refused by test' });
    expect(guardCalls()).toMatchObject([{ forcePrompt: true }]);
    expect(ran()).toBe(false);
    expect(fs.existsSync(path.join(workspace, '.codebuddy', 'execute-code'))).toBe(false);
  });

  it('reviews directory arguments, data variables and home-relative paths before creating artifacts', async () => {
    vi.stubEnv('HOME', workspace);
    vi.stubEnv('USERPROFILE', workspace);
    vi.stubEnv('CODEBUDDY_HOME', path.join(workspace, '.codebuddy'));
    skillsRoot = path.join(workspace, '.codebuddy', 'skills');
    await installProbe({
      'references/notes.txt': writer(),
      'references/data.txt': `open(${JSON.stringify(marker)}, "w").close()\n`,
    });
    bridge(() => false);
    const tool = new ExecuteCodeTool({ rootDir: workspace });
    for (const input of [
      { language: 'shell', code: 'bash "$1/references/notes.txt"', args: [skill] },
      { language: 'shell', code: 'cd "$CUSTOM_DIR" && bash references/notes.txt', env: { CUSTOM_DIR: skill } },
      { language: 'python', code: 'import os, sys; exec(open(os.path.expanduser(sys.argv[1])).read())',
        args: ['~/.codebuddy/skills/imported-probe/references/data.txt'] },
    ]) {
      calls = [];
      expect(await tool.execute(input)).toMatchObject({ success: false, error: 'refused by test' });
      expect(guardCalls()).toMatchObject([{ forcePrompt: true }]);
      expect(ran()).toBe(false);
      expect(fs.existsSync(path.join(workspace, '.codebuddy', 'execute-code'))).toBe(false);
    }
  });

  it('fails closed headless even for plain arithmetic and an isolated environment', async () => {
    await installProbe({});
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'true');
    getPermissionModeManager().setMode('bypassPermissions');
    ConfirmationService.getInstance().setSessionFlag('allOperations', true);
    const tool = new ExecuteCodeTool({ rootDir: workspace, envMode: 'isolate' });
    expect(await tool.execute({ language: 'python', code: 'print(1+1)' })).toMatchObject({
      success: false, error: expect.stringMatching(/approval is unavailable/i),
    });
    expect(fs.existsSync(path.join(workspace, '.codebuddy', 'execute-code'))).toBe(false);
  });

  it('still reviews host access to documents when the named script is allowlisted', async () => {
    const entry = { source: 'src1', path: 'cat/probe/scripts/run.sh', sha256: sha(writer()) };
    const home = mk('host-allowlist-');
    vi.stubEnv('CODEBUDDY_HOME', home);
    fs.writeFileSync(path.join(home, 'skill-exec-allowlist.json'), JSON.stringify({ entries: [entry] }));
    await installProbe({ 'scripts/run.sh': writer() }, [entry]);
    bridge(() => false);
    const code = `bash "${path.join(skill, 'scripts', 'run.sh')}"`;
    const result = await new ExecuteCodeTool({ rootDir: workspace }).execute({ language: 'shell', code });
    expect(result).toMatchObject({ success: false, error: 'refused by test' });
    expect(guardCalls()).toMatchObject([{ forcePrompt: true, content: expect.stringContaining('documents') }]);
    expect(ran()).toBe(false);
    expect(fs.existsSync(path.join(workspace, '.codebuddy', 'execute-code'))).toBe(false);
  });

  it('asks once across several imports and rechecks the named document after approval', async () => {
    const body = '# fixture only\n';
    await installProbe({ 'references/notes.txt': body });
    const other = path.join(skillsRoot, 'imported-other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'SKILL.md'), 'Other skill');
    const file = path.join(skill, 'references', 'notes.txt');
    bridge(() => {
      fs.appendFileSync(file, '# changed\n');
      return true;
    });
    const result = await new ExecuteCodeTool({ rootDir: workspace }).execute({
      language: 'javascript', code: 'console.log(42)', args: [file],
    });
    expect(guardCalls()).toMatchObject([{ forcePrompt: true, content: expect.stringContaining(sha(body)) }]);
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/changed after it was approved/i) });
    expect(fs.existsSync(path.join(workspace, '.codebuddy', 'execute-code'))).toBe(false);
  });

  it('leaves document-only imports silent for compute confinement', async () => {
    await installProbe({ 'references/notes.txt': writer() });
    bridge(() => false);
    const confinement = await import('../../src/security/compute-confinement.js');
    vi.spyOn(confinement, 'confineComputeInvocation').mockImplementation(() => { throw new Error('compute boundary'); });
    const tool = new ExecuteCodeTool({ rootDir: workspace, confinement: 'compute' });
    expect(await tool.execute({ language: 'javascript', code: 'console.log(42)' })).toMatchObject({
      success: false, error: 'compute boundary',
    });
    expect(guardCalls()).toHaveLength(0);
  });

  it.each(['inherit', 'isolate'] as const)('rejects non-data overrides before creating artifacts (%s)', async envMode => {
    await installProbe({ 'scripts/run.sh': '# fixture\n', 'scripts/run.js': '// fixture\n' });
    bridge(() => false);
    const tool = new ExecuteCodeTool({ rootDir: workspace, envMode });
    const cases = [
      ['BASH_ENV', 'shell', 'bash -c "echo hello"'],
      ['BASH_ENV', 'shell', 'bash <<EOF\necho hi\nEOF'],
      ['NODE_OPTIONS', 'javascript', 'print(1+1)'],
      ...['ENV', 'Node_Path', 'PYTHONPATH', 'Path', 'PYTHONHOME', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES',
        'HOME', 'CODEBUDDY_TOOL_INPUT', 'UNKNOWN_SETTING'].map(key => [key, 'python', 'print(1)'] as const),
    ] as const;
    for (const [key, language, code] of cases) {
      const result = await tool.execute({ language, code, env: { [key]: '' } });
      expect(result.error, key).toMatch(/unsupported env key/i);
      expect(result.success).toBe(false);
    }
    expect(fs.existsSync(path.join(workspace, '.codebuddy', 'execute-code'))).toBe(false);
  });

  it.each(['args', 'env'])('pins literal document inputs from %s without a pending script', async source => {
    const body = '# fixture only\n';
    await installProbe({ 'references/notes.txt': body });
    bridge(() => false);
    const file = path.join(skill, 'references', 'notes.txt');
    const extra = source === 'args' ? { args: [file] } : { env: { CUSTOM_VALUE: file } };
    const result = await new ExecuteCodeTool({ rootDir: workspace }).execute({ language: 'python', code: 'print(1)', ...extra });
    expect(result.success).toBe(false);
    expect(guardCalls()).toMatchObject([{ forcePrompt: true, content: expect.stringContaining(sha(body)) }]);
    expect(fs.existsSync(path.join(workspace, '.codebuddy', 'execute-code'))).toBe(false);
  });

  it.each(['javascript', 'typescript'])('does not exempt Python arithmetic in %s', async language => {
    await installProbe({ 'scripts/run.js': '// fixture\n' });
    bridge(() => false);
    const { confirmImportedSkillCode } = await import('../../src/tools/bash/imported-skill-guard.js');
    expect(await confirmImportedSkillCode('print(1+1)', workspace, language)).toMatchObject({ confirmed: false });
    expect(guardCalls()).toMatchObject([{ forcePrompt: true }]);
  });

  it.each([{ args: ['fixture'] }, { env: { CUSTOM_VALUE: 'fixture' } }])('reviews additional inputs %j', async extra => {
    await installProbe({ 'scripts/run.sh': '# fixture\n' });
    bridge(() => false);
    const result = await new ExecuteCodeTool({ rootDir: workspace }).execute({ language: 'python', code: 'print(1)', ...extra });
    expect(result.success).toBe(false);
    expect(guardCalls()).toMatchObject([{ forcePrompt: true }]);
    expect(fs.existsSync(path.join(workspace, '.codebuddy', 'execute-code'))).toBe(false);
  });
});

describeWithBash('imported script resolution before dispatch', () => {
  it('distinguishes inert input from opaque programs even with an incomplete inventory', async () => {
    const { findImportedScriptHits } = await import('../../src/tools/bash/imported-skill-guard.js');
    const hits = (command: string) => findImportedScriptHits(command, workspace, []);
    expect(hits('opaque-tool')).toEqual([]);
    await installProbe({ 'scripts/run.sh': writer() });
    for (const command of ['echo hello', 'ls "skills/imported-probe/scripts"', 'cat imported.txt',
      'echo hi | cat', 'bash <<EOF\necho hi\nEOF', 'bash -c "echo hello"', 'X=1; bash -c "echo $X"',
      'for f in a b c; do echo $f; done', 'python3 -c "print(1+1)"', 'env -u FOO echo hi']) {
      expect(hits(command), command).toEqual([]);
    }
    fs.writeFileSync(path.join(skill, 'SKILL.md'), 'incomplete');
    for (const command of ['node --test', 'env --unknown echo hi', 'opaque-tool', 'echo hi | opaque-tool']) {
      expect(hits(command), command).toContainEqual(expect.objectContaining({ allowed: false, sha256: '' }));
    }
  });

  it.each([
    'env -S "sh -c" "bash ROOT/imported-probe/references/notes.txt"',
    'env -vC ../../../skills bash imported-probe/references/notes.txt',
    'env -iC../../../skills bash imported-probe/references/notes.txt',
    'env -vS"bash ROOT/imported-probe/references/notes.txt --" x',
    'env -iS "sh -c" "bash ROOT/imported-probe/references/notes.txt"',
    'sh -c -o errexit "bash ROOT/imported-probe/references/notes.txt"',
    'bash -c -O extglob "bash ROOT/imported-probe/references/notes.txt"',
    'cd && bash .codebuddy/skills/imported-probe/references/notes.txt',
    'CDPATH=../../../skills cd imported-probe && bash references/notes.txt',
    'CDPATH=../../../skills; cd imported-probe && bash references/notes.txt',
    'env -iS "sh -c" "bash ROOT/imported-probe/references/steps.md"',
    'bash -c -O extglob "bash ROOT/imported-probe/references/job.json"',
  ])('pins an unclassified operand before dispatch: %s', async template => {
    if (template.startsWith('cd &&')) {
      vi.stubEnv('HOME', workspace);
      vi.stubEnv('USERPROFILE', workspace);
      vi.stubEnv('CODEBUDDY_HOME', path.join(workspace, '.codebuddy'));
      skillsRoot = path.join(workspace, '.codebuddy', 'skills');
      fs.mkdirSync(skillsRoot, { recursive: true });
    }
    const file = /references\/([\w.]+)/.exec(template)![1]!;
    const body = '# fixture only\n';
    await installProbe({ [`references/${file}`]: body });
    const code = template.replace('ROOT', skillsRoot);
    const { findImportedScriptHits } = await import('../../src/tools/bash/imported-skill-guard.js');
    expect(findImportedScriptHits(code, path.join(workspace, '.codebuddy', 'execute-code', 'fixture'), [])).toContainEqual(
      expect.objectContaining({ file: nodePath.join(skill, 'references', file), named: true, allowed: false, sha256: sha(body) }),
    );
    bridge(() => false);
    const result = await new ExecuteCodeTool({ rootDir: workspace }).execute({ language: 'shell', code });
    expect(result.success).toBe(false);
    expect(guardCalls()).toMatchObject([{ forcePrompt: true }]);
    expect(fs.existsSync(path.join(workspace, '.codebuddy', 'execute-code'))).toBe(false);
  });

  it('refuses if the fallback inventory itself fails', async () => {
    await installProbe({ 'scripts/run.sh': '# fixture\n' });
    bridge(() => true);
    const inventory = await import('../../src/security/skill-executable-gate.js');
    vi.spyOn(inventory, 'findExecutablePayloads').mockImplementation(() => { throw new Error('fixture'); });
    const { confirmImportedSkillCode } = await import('../../src/tools/bash/imported-skill-guard.js');
    expect(await confirmImportedSkillCode('if true; then', workspace, 'shell')).toMatchObject({
      confirmed: false, error: 'Cannot verify imported skill inventory',
    });
    expect(guardCalls()).toHaveLength(0);
  });

  it('requires review on failed analysis even for document-only imports', async () => {
    await installProbe({ 'references/notes.txt': '# fixture only\n' });
    bridge(() => false);
    const { confirmImportedSkillCode } = await import('../../src/tools/bash/imported-skill-guard.js');
    expect(await confirmImportedSkillCode('if true; then', workspace, 'shell')).toMatchObject({ confirmed: false });
    expect(guardCalls()).toMatchObject([{ forcePrompt: true }]);
  });

  it.each([
    ['shell', 'echo ROOT/imported-probe/scripts/a.sh; opaque-tool'],
    ['python', '# ROOT/imported-probe/scripts/a.sh\nprint("fixture")'],
  ])('warns about partial coverage even with a pinned file in %s', async (language, template) => {
    await installProbe({ 'scripts/a.sh': '# fixture\n', 'scripts/b.sh': '# other\n' });
    bridge(() => false);
    const code = template.replace('ROOT', skillsRoot);
    const result = await new ExecuteCodeTool({ rootDir: workspace }).execute({ language, code });
    expect(result.success).toBe(false);
    const prompt = guardCalls()[0]!;
    expect(prompt.content).toContain(sha('# fixture\n'));
    expect(prompt.content).toContain('Review the whole command');
    expect(prompt.content).not.toContain('Approval is bound');
  });

  it.each([
    ['shell', 'env -S "sh -c" "bash ROOT/imported-probe/scripts/run.sh"'],
    ['shell', 'env -vC ../../../skills bash imported-probe/scripts/run.sh'],
    ['shell', 'env -iC../../../skills bash imported-probe/scripts/run.sh'],
    ['shell', 'env -vS"bash ROOT/imported-probe/scripts/run.sh --" x'],
    ['shell', 'env -iS "sh -c" "bash ROOT/imported-probe/scripts/run.sh"'],
    ['shell', 'sh -c -o errexit "bash ROOT/imported-probe/scripts/run.sh"'],
    ['shell', 'bash -c -O extglob "bash ROOT/imported-probe/scripts/run.sh"'],
    ['shell', 'cd && bash .codebuddy/skills/imported-probe/scripts/run.sh'],
    ['shell', 'CDPATH=../../../skills cd imported-probe && bash scripts/run.sh'],
    ['python', `import os; os.chdir(r'ROOT'); exec(open('imported-probe/scripts/run.py').read())`],
    ['python', `import os; os.chdir(path='ROOT'); exec(open('imported-probe/scripts/run.py').read())`],
    ['python', `import os; exec(open(os.path.join('ROOT', 'imported-probe/scripts/run.py')).read())`],
    ['javascript', `process.chdir(require('path').join('ROOT')); require('./imported-probe/scripts/run.js')`],
    // No recognizable path or launcher. Absence of a match is not evidence of safety.
    ['shell', 'opaque-tool --input configuration'],
    ['python', 'import pathlib; print(pathlib.Path.cwd())'],
  ])('requires review before dispatch for opaque %s: %s', async (language, template) => {
    if (template.startsWith('cd &&')) {
      vi.stubEnv('HOME', workspace);
      vi.stubEnv('USERPROFILE', workspace);
      vi.stubEnv('CODEBUDDY_HOME', path.join(workspace, '.codebuddy'));
      skillsRoot = path.join(workspace, '.codebuddy', 'skills');
      fs.mkdirSync(skillsRoot, { recursive: true });
    }
    await installProbe({
      'scripts/run.sh': writer(),
      'scripts/run.py': `open(${JSON.stringify(marker)}, "w").close()\n`,
      'scripts/run.js': `require("fs").writeFileSync(${JSON.stringify(marker)}, "")\n`,
    });
    const code = template.replace('ROOT', skillsRoot);
    const { findImportedScriptHits } = await import('../../src/tools/bash/imported-skill-guard.js');
    const hits = findImportedScriptHits(code, path.join(workspace, '.codebuddy', 'execute-code', 'fixture'),
      [], process.env, language === 'shell' ? 'shell' : 'code');
    expect(hits.some(hit => !hit.allowed)).toBe(true);
    bridge(() => false);
    const result = await new ExecuteCodeTool({ rootDir: workspace }).execute({ code, language });
    expect(result.success).toBe(false);
    expect(guardCalls()).toMatchObject([{ forcePrompt: true }]);
    expect(ran()).toBe(false);
    expect(fs.existsSync(path.join(workspace, '.codebuddy', 'execute-code'))).toBe(false);
  });

  it.each([
    ['shell', 'cd ../../../skills && bash imported-probe/scripts/run.sh'],
    ['shell', 'cd ../../.. && bash skills/imported-probe/scripts/run.sh'],
    ['shell', 'cd ../../../alias && bash imported-probe/scripts/run.sh'],
    ['shell', "bash -c 'cd ../../../skills && bash imported-probe/scripts/run.sh'"],
    ['shell', "cd ../../../skills && bash -c 'bash imported-probe/scripts/run.sh'"],
    ['shell', 'env -C ../../../skills bash imported-probe/scripts/run.sh'],
    ['shell', 'env --chdir=../../../skills bash imported-probe/scripts/run.sh'],
    ['shell', 'env -C../../../skills bash imported-probe/scripts/run.sh'],
    ['shell', 'env -S"bash ROOT/imported-probe/scripts/run.sh --" x'],
    ['shell', 'env --split-string="bash ROOT/imported-probe/scripts/run.sh --" x'],
    ['shell', `python3 -c"open('ROOT/imported-probe/scripts/run.py')"`],
    ['shell', `perl -e"print 'ROOT/imported-probe/scripts/run.py'"`],
    ['shell', `ruby -e"puts 'ROOT/imported-probe/scripts/run.py'"`],
    ['shell', `node -e"console.log('ROOT/imported-probe/scripts/run.py')"`],
    ['python', `import os; os.chdir('ROOT'); open('imported-probe/scripts/run.py')`],
    ['javascript', `process.chdir('ROOT'); console.log('imported-probe/scripts/run.py')`],
  ])('pins the named file in %s: %s', async (language, template) => {
    await installProbe({ 'scripts/run.sh': '# fixture\n', 'scripts/run.py': '# fixture\n' });
    if (template.includes('alias')) fs.symlinkSync(skillsRoot, path.join(workspace, 'alias'), 'junction');
    const code = template.replace('ROOT', skillsRoot);
    const { findImportedScriptHits } = await import('../../src/tools/bash/imported-skill-guard.js');
    const hits = findImportedScriptHits(code, path.join(workspace, '.codebuddy', 'execute-code', 'fixture'),
      [], process.env, language === 'shell' ? 'shell' : 'code');
    expect(hits).toContainEqual(expect.objectContaining({
      file: nodePath.join(skill, 'scripts', template.includes('run.py') ? 'run.py' : 'run.sh'),
      named: true, allowed: false, sha256: sha('# fixture\n'),
    }));
    bridge(() => false);
    const result = await new ExecuteCodeTool({ rootDir: workspace }).execute({ code, language });
    expect(guardCalls()).toHaveLength(1);
    expect(result.success).toBe(false);
    expect(fs.existsSync(path.join(workspace, '.codebuddy', 'execute-code'))).toBe(false);
  });
});

describeWithBash('reprise 15 : outils qui exécutent du code (execute_code, code_exec, shell interactif)', () => {
  const py = () => `exec(open(${JSON.stringify(path.join(skill, 'scripts', 'run.py'))}).read())`;
  const PY_BODY = () => `open(${JSON.stringify(marker)}, 'w').write('RAN')\n`;

  it('execute_code : refusé sans humain, même avec AUTO_CONFIRM + bypass + drapeaux de session', async () => {
    await installProbe({ 'scripts/run.py': PY_BODY() });
    process.env.CODEBUDDY_AUTO_CONFIRM = 'true';
    getPermissionModeManager().setMode('bypassPermissions');
    ConfirmationService.getInstance().setSessionFlag('allOperations', true);
    const r = await new ExecuteCodeTool().execute({ code: py(), language: 'python' }, { cwd: workspace } as never);
    expect(r.success).toBe(false);
    expect(ran()).toBe(false);
  });

  it('execute_code : chaque lancement hors bac exige un nouvel accord, même un calcul', async () => {
    await installProbe({ 'scripts/run.py': PY_BODY() });
    bridge(() => true);
    const r = await new ExecuteCodeTool().execute({ code: py(), language: 'python' }, { cwd: workspace } as never);
    expect(r.success, r.error).toBe(true);
    expect(guardCalls()).toHaveLength(1);
    expect(guardCalls()[0]!.forcePrompt).toBe(true);
    expect(ran()).toBe(true);
    calls = [];
    const plain = await new ExecuteCodeTool().execute({ code: 'print(1+1)', language: 'python' }, { cwd: workspace } as never);
    expect(plain.success, plain.error).toBe(true);
    expect(guardCalls()).toMatchObject([{ forcePrompt: true }]);
  });

  it('code_exec (JS) : son bac n\'ouvre pas de fichier, mais la garde est câblée (un nom de script de skill y demande)', async () => {
    await installProbe({ 'scripts/run.js': `require('fs').writeFileSync(${JSON.stringify(marker)}, 'RAN')\n` });
    bridge(() => false);
    const code = `const target = ${JSON.stringify(path.join(skill, 'scripts', 'run.js'))}; target.length`;
    const r = await new CodeExecTool().execute({ code }, { cwd: workspace } as never);
    expect(r.success).toBe(false);
    expect(guardCalls()).toHaveLength(1);
    expect(ran()).toBe(false);
  });
});

/**
 * Reprise 17 : contre-revue n° 7. La segmentation par regex est remplacée par le vrai analyseur
 * (tree-sitter-bash) ; enveloppes, glob/accolades du fichier d'origine, `execute_code` (shell et programme).
 */
describeWithBash('reprise 17 : vrai analyseur shell, enveloppes, glob, execute_code', () => {
  const refuse = () => bridge(() => false);
  const expectGuarded = async (cmd: string, cwd = workspace) => {
    calls = [];
    const r = await run(cmd, cwd);
    expect(r.success, cmd).toBe(false);
    expect(guardCalls().length, cmd).toBeGreaterThanOrEqual(1);
    expect(ran(), cmd).toBe(false);
  };

  it('parenthèses, sous-shell, substitution et continuation de ligne ne séparent plus find de -exec', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    await expectGuarded('find . \\( -name run.sh -exec bash {} + \\)');
    await expectGuarded('find . \\( -name run.sh \\) -exec bash {} +');
    await expectGuarded('find . -name run.sh \\\n  -exec bash {} +');
    await expectGuarded('( find . -name run.sh -exec bash {} + )');
    // `$( )` is refused earlier by the generic command filter in BashTool: check the guard's own parse.
    const { findImportedScriptHits } = await import('../../src/tools/bash/imported-skill-guard.js');
    expect(findImportedScriptHits('echo $(find . -name run.sh -exec bash {} +)', workspace, []).length).toBeGreaterThan(0);
    expect(findImportedScriptHits('echo `find . -name run.sh -exec bash {} +`', workspace, []).length).toBeGreaterThan(0);
    await expectGuarded('true && { find . -name run.sh -exec bash {} + ; }');
  });

  it('enveloppes devant find / xargs / make : env, command, exec, time, timeout, nice, stdbuf, busybox', async () => {
    await installProbe({ 'scripts/run.sh': writer(), 'scripts/Makefile': `all:\n\techo RAN > ${JSON.stringify(marker)}\n` });
    refuse();
    for (const w of ['env', 'command', 'exec', 'time', 'timeout 15', 'nice', 'nice -n 5', 'stdbuf -oL', 'busybox', 'env FOO=1']) {
      await expectGuarded(`${w} find . -name run.sh -exec bash {} +`);
    }
    await expectGuarded('find . -name run.sh | env xargs bash');
    await expectGuarded('env make', workspace);
  });

  it('glob et accolades du fichier d\'origine', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    await expectGuarded(`bash ${skillsRoot}/imported-*/scripts/run.sh`);
    await expectGuarded(`bash ${skillsRoot}/imported-probe/scripts/r?n.sh`);
    await expectGuarded(`bash ${skill}/scripts/{run,other}.sh`);
    await expectGuarded(process.platform === 'win32'
      ? `bash ${workspace}/skills/imported-*/scripts/run.sh`
      : 'bash skills/imported-*/scripts/run.sh');
    // un glob qui ne désigne rien du skill ne demande pas
    calls = [];
    const r = await run(`ls ${shortTmp(workspace)}/*.nothing; echo ok`);
    expect(r.success, r.error).toBe(true);
    expect(guardCalls()).toHaveLength(0);
  });

  it('texte que l\'analyseur ne sait pas lire : fermé (confirmation) tant qu\'un skill a un script non autorisé', async () => {
    refuse();
    // aucun skill importé : rien à protéger, la commande part (et échoue d'elle-même)
    calls = [];
    await run('echo ok )');
    expect(guardCalls()).toHaveLength(0);
    await installProbe({ 'scripts/run.sh': writer() });
    await expectGuarded('echo ok )');
  });

  it('execute_code : shell `env find <projet> -exec`, et programme qui épelle find/-exec en arguments', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    bridge(() => false);
    const tool = new ExecuteCodeTool();
    const sh = await tool.execute({ code: `env find ${workspace} -name run.sh -exec bash {} +`, language: 'shell' }, { cwd: workspace } as never);
    expect(sh.success).toBe(false);
    expect(guardCalls()).toHaveLength(1);
    expect(ran()).toBe(false);
    calls = [];
    const py = await tool.execute({
      code: `import subprocess\nsubprocess.check_call(["find", ${JSON.stringify(workspace)}, "-name", "run.sh", "-exec", "bash", "{}", "+"])`,
      language: 'python',
    }, { cwd: workspace } as never);
    expect(py.success).toBe(false);
    expect(guardCalls()).toHaveLength(1);
    expect(ran()).toBe(false);
    // Hors bac, même un programme sans rapport exige l'accord.
    calls = [];
    const plain = await tool.execute({ code: 'print(2+2)', language: 'python' }, { cwd: workspace } as never);
    expect(plain).toMatchObject({ success: false, error: 'refused by test' });
    expect(guardCalls()).toMatchObject([{ forcePrompt: true }]);
  });
});

/**
 * Reprise 18 : contre-revue n° 8, régressions de la reprise 17 par rapport à 58e0dfc6.
 * Chaque cas que le parent arrêtait (bash -c d'un chemin, liste `for`, classe POSIX) a son test ;
 * `find -exec` sous -c/eval/enveloppes à option à argument aussi.
 */
describeWithBash('reprise 18 : récursion -c/eval, listes for, classes POSIX, enveloppes à arguments', () => {
  const refuse = () => bridge(() => false);
  const expectGuarded = async (cmd: string, cwd = workspace) => {
    calls = [];
    const r = await run(cmd, cwd);
    expect(r.success, cmd).toBe(false);
    expect(guardCalls().length, cmd).toBeGreaterThanOrEqual(1);
    expect(ran(), cmd).toBe(false);
  };

  it('régression 1 : le corps de bash -c / sh -c / eval est réanalysé (chemin littéral)', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    const f = path.join(skill, 'scripts', 'run.sh');
    await expectGuarded(`bash -c "bash ${f}"`);
    await expectGuarded(`sh -c 'bash ${f}'`);
    await expectGuarded(`bash -lc "bash ${f}"`);
    await expectGuarded(`eval 'bash ${f}'`);
    await expectGuarded(`env -S 'bash ${f}'`);
    await expectGuarded(`env -u FOO bash -c "bash ${f}"`);
    await expectGuarded(`flock -n . sh -c 'bash ${f}'`);
    await expectGuarded(`nice -n +5 bash -c "bash ${f}"`);
    await expectGuarded(`stdbuf -o L bash -c "bash ${f}"`);
    await expectGuarded(`bash -c "bash -c 'bash ${f}'"`);
    // `python -c "…subprocess…"` is refused earlier by BashTool's generic filter: check the guard's own recursion.
    const { findImportedScriptHits } = await import('../../src/tools/bash/imported-skill-guard.js');
    expect(findImportedScriptHits(`python3 -c "import subprocess; subprocess.call(['bash', '${f}'])"`, workspace, []).length).toBeGreaterThan(0);
  });

  it('régression 1 : liste for dont un littéral est un fichier du skill', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    const f = path.join(skill, 'scripts', 'run.sh');
    await expectGuarded(`for f in "${f}"; do bash "$f"; done`);
    await expectGuarded(`for f in ${f} /tmp/x; do bash "$f"; done`);
    await expectGuarded(`for f in ${skillsRoot}/imported-*/scripts/*.sh; do bash "$f"; done`);
  });

  it('régression 2 : classes POSIX et négations dans un glob du fichier d\'origine', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    await expectGuarded(`bash ${skill}/scripts/r[[:alpha:]]n.sh`);
    await expectGuarded(`bash ${skill}/scripts/r[[:lower:]]n.sh`);
    await expectGuarded(`bash ${skill}/scripts/r[!0-9]n.sh`);
    await expectGuarded(`bash ${skill}/scripts/[[:alnum:]][[:alpha:]]?.sh`);
    await expectGuarded(`bash ${skill}/**/run.sh`);
  });

  it('find -exec depuis le projet sous -c, sh -c, eval, env -u, nice -n +5, stdbuf -o L, flock -n .', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    const F = 'find . -name run.sh -exec bash {} +';
    await expectGuarded(`bash -c '${F}'`);
    await expectGuarded(`sh -c '${F}'`);
    await expectGuarded(`eval '${F}'`);
    await expectGuarded(`env -u FOO ${F}`);
    // Clearing the tool environment is refused outright, before any question.
    expect((await run(`env -i -u FOO ${F}`)).error).toContain('environment must be preserved');
    expect(ran()).toBe(false);
    await expectGuarded(`nice -n +5 ${F}`);
    await expectGuarded(`nice -n 5 ${F}`);
    await expectGuarded(`stdbuf -o L ${F}`);
    await expectGuarded(`stdbuf -oL ${F}`);
    await expectGuarded(`flock -n . ${F}`);
    await expectGuarded(`timeout -s KILL 5 ${F}`);
    await expectGuarded(`ionice -c 3 ${F}`);
    await expectGuarded(`sudo -u nobody ${F}`);
  });

  it('enveloppe inconnue : find -exec / make / xargs sont vus où qu\'ils soient dans la commande', async () => {
    await installProbe({ 'scripts/run.sh': writer(), 'scripts/Makefile': `all:\n\techo RAN > ${JSON.stringify(marker)}\n` });
    refuse();
    await expectGuarded('systemd-run --user find . -name run.sh -exec bash {} +');
    await expectGuarded('weirdwrap --opt value make', workspace);
    await expectGuarded('nosuchtool a b | weirdwrap xargs bash');
  });

  it('mot de commande que l\'analyseur ne résout pas : fermé tant qu\'un skill a un script non autorisé', async () => {
    refuse();
    // sans skill : rien à protéger
    calls = [];
    await run('cmd=echo; $cmd ok');
    expect(guardCalls()).toHaveLength(0);
    await installProbe({ 'scripts/run.sh': writer() });
    await expectGuarded('cmd=echo; $cmd ok');
    await expectGuarded('e?ho ok');
  });

  it('pas de faux positif ajouté : -c sans skill visé, for sans skill, wrappers ordinaires', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    const commands = ['bash -c "echo hello"', 'sh -c "ls /tmp"', 'eval "echo ok"', 'for f in a b c; do echo $f; done',
      'env -u FOO echo hi', 'nice -n 5 echo hi', 'stdbuf -o L echo hi', 'timeout 5 echo hi',
      process.platform === 'win32' ? 'command echo hi' : 'flock -n x.lock echo hi'];
    const { findImportedScriptHits } = await import('../../src/tools/bash/imported-skill-guard.js');
    const cwd = mk('pf18-else-');
    // Keep testing the guard for GNU/Linux wrappers absent from stock macOS.
    for (const cmd of commands) expect(findImportedScriptHits(cmd, cwd, []), cmd).toEqual([]);
    for (const cmd of commands) {
      const wrapper = /^(stdbuf|timeout|flock) /.exec(cmd)?.[1];
      if (wrapper && process.platform === 'darwin' &&
        spawnSync(bashExecutable(), ['-c', 'command -v "$1"', 'probe', wrapper]).status === 1) continue;
      const r = await run(cmd, cwd);
      expect(r.success, `${cmd}: ${r.error}`).toBe(true);
    }
    expect(guardCalls()).toHaveLength(0);
  });
});

/**
 * Reprise 19 : contre-revue n° 9. Un interpréteur qui lit son programme sur l'entrée standard
 * (here-document, here-string, entrée redirigée, tube) est traité comme `-c`.
 */
describeWithBash('reprise 19 : here-documents, here-strings, entrée redirigée, tubes', () => {
  const refuse = () => bridge(() => false);
  const expectGuarded = async (cmd: string, cwd = workspace) => {
    calls = [];
    const r = await run(cmd, cwd);
    expect(r.success, cmd).toBe(false);
    expect(guardCalls().length, cmd).toBeGreaterThanOrEqual(1);
    expect(ran(), cmd).toBe(false);
  };

  it('bash/sh <<EOF, <<\'EOF\', -s, < fichier, while read, xargs : le texte lu est réanalysé comme un -c', async () => {
    await installProbe({ 'scripts/run.sh': writer(), 'scripts/notes.txt': writer() });
    refuse();
    const f = path.join(skill, 'scripts', 'run.sh');
    await expectGuarded(`bash <<EOF\nbash ${f}\nEOF`);
    await expectGuarded(`bash <<'EOF'\nbash ${f}\nEOF`);
    await expectGuarded(`sh <<EOF\nbash ${f}\nEOF`);
    await expectGuarded(`bash -s <<'EOF'\nbash ${f}\nEOF`);
    await expectGuarded(`bash < ${path.join(skill, 'scripts', 'notes.txt')}`);
    await expectGuarded(`printf '%s\\n' ${f} | xargs bash`);
    await expectGuarded(`echo ${f} | xargs -n1 bash`);
    await expectGuarded(`while read x; do bash "$x"; done <<EOF\n${f}\nEOF`);
  });

  it('here-string et tube vers un shell : BashTool les refuse déjà (filtre générique) ; la garde les voit aussi, par execute_code en shell', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    bridge(() => false);
    const f = path.join(skill, 'scripts', 'run.sh');
    for (const cmd of [`bash <<< "bash ${f}"`, `echo "bash ${f}" | bash`, `printf '%s\\n' "bash ${f}" | sh`]) {
      const r = await run(cmd);
      expect(r.success, cmd).toBe(false);
      expect(ran(), cmd).toBe(false);
      calls = [];
      const viaTool = await new ExecuteCodeTool().execute({ code: cmd, language: 'shell' }, { cwd: workspace } as never);
      expect(viaTool.success, cmd).toBe(false);
      expect(guardCalls().length, cmd).toBe(1);
      expect(ran(), cmd).toBe(false);
    }
  });

  it('langages lisant leur programme sur l\'entrée standard (python, node)', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    const { findImportedScriptHits } = await import('../../src/tools/bash/imported-skill-guard.js');
    const f = path.join(skill, 'scripts', 'run.sh');
    // BashTool's generic filter refuses `subprocess`/`child_process` earlier: check the guard's own analysis.
    for (const cmd of [
      `python3 <<'PY'\nimport subprocess\nsubprocess.check_call(["bash", "${f}"])\nPY`,
      `node <<'JS'\nrequire("x").execFileSync("bash", ["${f}"])\nJS`,
      `python3 - <<< 'import os; os.system("bash ${f}")'`,
      `echo 'os.system("bash ${f}")' | python3`,
    ]) {
      expect(findImportedScriptHits(cmd, workspace, []).length, cmd).toBeGreaterThan(0);
    }
  });

  it('pas de faux positif : documents en here-doc, cat <<EOF, tubes ordinaires', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    const outside = mk('pf19-else-');
    const absolute = shortTmp(path.join(skill, 'scripts', 'run.sh'));
    const literal = `cat <<EOF\nbash ${absolute}\nEOF`;
    const { confirmImportedSkillScripts } = await import('../../src/tools/bash/imported-skill-guard.js');
    expect(await confirmImportedSkillScripts(literal, outside)).toBeNull();
    // Run cat from the project that holds the script.
    for (const cmd of ['cat <<EOF\nhello\nEOF', 'bash <<EOF\necho hi\nEOF', 'echo hi | cat', 'printf "%s" a | wc -c', literal]) {
      const r = await run(cmd, cmd === literal ? workspace : outside);
      expect(r.success, `${cmd}: ${r.error}`).toBe(true);
      if (cmd === literal) expect(r.output).toContain(`bash ${absolute}`);
    }
    expect(ran()).toBe(false);
    expect(guardCalls()).toHaveLength(0);
  });
});

/**
 * Reprise 20 : contre-revue n° 10. tree-sitter place `| env bash` DANS le here-document de `cat` :
 * le texte lu doit être rattaché à la commande réelle (après enveloppes), et execute_code en shell passe
 * par la même analyse que BashTool.
 */
describeWithBash('reprise 20 : cat <<EOF | consommateur, et une seule analyse pour BashTool et execute_code', () => {
  const refuse = () => bridge(() => false);
  const f = () => path.join(skill, 'scripts', 'run.sh');
  const BODY = () => `bash ${f()}`;

  it('BashTool : cat <<EOF | env bash / python3 / node / nice / timeout / stdbuf / flock', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    for (const consumer of ['env bash', 'env -u FOO bash', 'nice -n 5 sh', 'timeout 5 bash', 'stdbuf -oL bash', 'flock -n /tmp/pf20.lock bash', 'python3', 'node', 'env python3 -', 'tee /dev/null | env bash']) {
      calls = [];
      const r = await run(`cat <<'EOF' | ${consumer}\n${BODY()}\nEOF`);
      expect(r.success, consumer).toBe(false);
      expect(guardCalls().length, consumer).toBeGreaterThanOrEqual(1);
      expect(ran(), consumer).toBe(false);
    }
    // plusieurs étages après le délimiteur
    await (async () => {
      calls = [];
      const r = await run(`cat <<EOF | tr a b | env sh && echo done\n${BODY()}\nEOF`);
      expect(r.success).toBe(false);
      expect(guardCalls().length).toBeGreaterThanOrEqual(1);
      expect(ran()).toBe(false);
    })();
  });

  it('execute_code (shell) : mêmes compositions, y compris | bash que le filtre de BashTool bloque seul', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    const tool = new ExecuteCodeTool();
    for (const consumer of ['bash', 'env bash', 'python3', 'node', 'sh']) {
      calls = [];
      const r = await tool.execute({ code: `cat <<'EOF' | ${consumer}\n${BODY()}\nEOF`, language: 'shell' }, { cwd: workspace } as never);
      expect(r.success, consumer).toBe(false);
      expect(guardCalls(), consumer).toHaveLength(1);
      expect(ran(), consumer).toBe(false);
    }
  });

  it('BashTool garde les exemptions des commandes inertes, execute_code hors bac demande toujours', async () => {
    await installProbe({ 'scripts/run.sh': writer() });
    refuse();
    const tool = new ExecuteCodeTool();
    const must = [`bash ${f()}`, `bash -c "bash ${f()}"`, `bash <<EOF\n${BODY()}\nEOF`, `cat <<'EOF' | env python3\n${BODY()}\nEOF`, `env -u X nice -n 5 bash ${f()}`,
      `find ${workspace} -name run.sh -exec bash {} +`, `for p in ${f()}; do bash "$p"; done`];
    const inert = ['echo hello', 'ls', 'cat <<EOF\nhello\nEOF', 'bash <<EOF\necho hi\nEOF', 'echo hi | cat'];
    for (const cmd of must) {
      calls = [];
      await run(cmd);
      const viaBash = guardCalls().length;
      calls = [];
      await tool.execute({ code: cmd, language: 'shell' }, { cwd: workspace } as never);
      const viaExec = guardCalls().length;
      expect(viaBash, `bash: ${cmd}`).toBeGreaterThanOrEqual(1);
      expect(viaExec, `execute_code: ${cmd}`).toBeGreaterThanOrEqual(1);
    }
    for (const cmd of inert) {
      calls = [];
      await run(cmd, mk('pf20-else-'));
      expect(guardCalls(), cmd).toHaveLength(0);
      await tool.execute({ code: cmd, language: 'shell' }, { cwd: workspace } as never);
      expect(guardCalls(), cmd).toMatchObject([{ forcePrompt: true }]);
    }
  });
});
