import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildBubblewrapArgs,
  createSandboxConfigForMode,
  OSSandbox,
} from '../../src/sandbox/os-sandbox.js';
import {
  buildBwrapArgv,
  buildDefaultPolicy,
  setNativeSandboxAdditionalPaths,
} from '../../src/security/native-sandbox.js';
import { getSandboxManager, resetSandboxManager } from '../../src/security/sandbox.js';
import { executeInWorkspaceSandbox } from '../../src/tools/bash/execution-policy.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { probeNativeSandbox } from '../sandbox/native-sandbox-ready.js';

const nativeProbe = await probeNativeSandbox();
const bwrapAvailable = process.platform === 'linux' && nativeProbe.bubblewrap.ok;

/**
 * Place temporary QA roots under `<cwd>/_qa` (gitignored) when outside `/tmp`
 * so D1 tests exercise real filesystem paths outside `/tmp` on the sealed `/` tmpfs.
 */
function makeQaRoot(): string {
  const repoQaParent = path.join(process.cwd(), '_qa');
  if (!repoQaParent.startsWith('/tmp/')) {
    fs.mkdirSync(repoQaParent, { recursive: true });
    return fs.mkdtempSync(path.join(repoQaParent, 'vitest-bac-ecriture-'));
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-bac-ecriture-'));
}

describe('bac bash (bwrap) : écriture dans cwd, --add-dir réel et refus net hors racines (D1, D2, D5)', () => {
  let qaRoot: string;
  let workspace: string;
  let existingOutside: string;
  let addDirReal: string;
  let addDirSymlink: string;

  beforeEach(() => {
    qaRoot = makeQaRoot();
    workspace = path.join(qaRoot, 'cwd');
    existingOutside = path.join(qaRoot, 'existant-hors-cwd');
    addDirReal = path.join(qaRoot, 'livrables-reels');
    addDirSymlink = path.join(qaRoot, 'livrables-lien');

    fs.mkdirSync(path.join(workspace, '.git', 'objects'), { recursive: true });
    fs.mkdirSync(path.join(workspace, '.git', 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(workspace, '.git', 'config'), '[core]\n');
    fs.mkdirSync(path.join(workspace, '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.codebuddy', 'settings.json'), '{}');
    fs.mkdirSync(path.join(workspace, 'node_modules'), { recursive: true });
    fs.mkdirSync(existingOutside, { recursive: true });
    fs.mkdirSync(addDirReal, { recursive: true });
    fs.symlinkSync(addDirReal, addDirSymlink);

    resetSandboxManager();
    setNativeSandboxAdditionalPaths([]);
    ConfirmationService.getInstance().resetSession();
    ConfirmationService.getInstance().setInteractiveBridge(null);
  });

  afterEach(() => {
    resetSandboxManager();
    setNativeSandboxAdditionalPaths([]);
    delete process.env.CODEBUDDY_IMPORTED_SKILL_ROOTS;
    ConfirmationService.getInstance().setInteractiveBridge(null);
    ConfirmationService.getInstance().resetSession();
    fs.rmSync(qaRoot, { recursive: true, force: true });
  });

  describe('configuration et argv bwrap (sans et avec --add-dir)', () => {
    it('D5 : monte le dossier de travail en écriture en mode workspace-write tout en gardant .git et .codebuddy en lecture seule', async () => {
      const config = await createSandboxConfigForMode('workspace-write', workspace);
      const realWorkspace = fs.realpathSync(workspace);
      expect(config.readWritePaths).toContain(realWorkspace);
      expect(config.readOnlyPaths).not.toContain(realWorkspace);
      expect(config.readOnlyPaths).toContain(path.join(realWorkspace, '.git'));
      expect(config.readOnlyPaths).toContain(path.join(realWorkspace, '.codebuddy'));
    });

    it('D2 : résout --add-dir via realpath et le monte en lecture-écriture (--bind) dans la politique et argv bwrap', async () => {
      setNativeSandboxAdditionalPaths([addDirSymlink]);
      const realAddDir = fs.realpathSync(addDirReal);
      const realWorkspace = fs.realpathSync(workspace);

      const osConfig = await createSandboxConfigForMode('workspace-write', workspace);
      expect(osConfig.readWritePaths).toEqual(expect.arrayContaining([realWorkspace, realAddDir]));
      expect(osConfig.readOnlyPaths).not.toContain(realAddDir);

      const policy = buildDefaultPolicy(workspace, {}, [addDirSymlink]);
      expect(policy).not.toHaveProperty('error');
      if ('error' in policy) throw new Error(policy.error);
      const argv = buildBwrapArgv(policy, ['/bin/true']);

      const bindPairs: Array<[string, string]> = [];
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--bind') {
          bindPairs.push([argv[i + 1] ?? '', argv[i + 2] ?? '']);
        }
      }
      expect(bindPairs).toContainEqual([realWorkspace, realWorkspace]);
      expect(bindPairs).toContainEqual([realAddDir, realAddDir]);
      expect(bindPairs).not.toContainEqual([addDirSymlink, addDirSymlink]);
    });

    it('D1 & D2 : buildBubblewrapArgs (OSSandbox) scelle / et /dev en lecture seule et branche aussi SandboxManager.allowPath', async () => {
      const realWorkspace = fs.realpathSync(workspace);
      const realAddDir = fs.realpathSync(addDirReal);

      // Sans --add-dir
      const baseCfg = new OSSandbox(await createSandboxConfigForMode('workspace-write', workspace)).getConfig();
      const baseArgv = buildBubblewrapArgs('/bin/sh', ['-c', 'true'], baseCfg);
      expect(baseArgv).toEqual(expect.arrayContaining(['--remount-ro', '/dev', '--remount-ro', '/']));
      expect(baseArgv).toEqual(expect.arrayContaining(['--bind', realWorkspace, realWorkspace]));
      const homeIdx = baseArgv.findIndex((tok, idx) => tok === '--setenv' && baseArgv[idx + 1] === 'HOME');
      expect(homeIdx).toBeGreaterThanOrEqual(0);
      expect(baseArgv[homeIdx + 2]).toBe('/tmp/home');
      expect(baseArgv).toEqual(expect.arrayContaining(['--dir', '/tmp/home']));

      // Même si config.env propage un HOME hôte non monté (cas de BashTool / execution-policy),
      // le bac force HOME=/tmp/home pour que $HOME existe et soit inscriptible sans exposer l'hôte.
      const envOverrideCfg = new OSSandbox({
        ...(await createSandboxConfigForMode('workspace-write', workspace)),
        env: { HOME: '/home/hote-non-monte-dans-bwrap' },
      }).getConfig();
      const envOverrideArgv = buildBubblewrapArgs('/bin/sh', ['-c', 'true'], envOverrideCfg);
      const overrideHomeIdx = envOverrideArgv.findIndex(
        (tok, idx) => tok === '--setenv' && envOverrideArgv[idx + 1] === 'HOME',
      );
      expect(overrideHomeIdx).toBeGreaterThanOrEqual(0);
      expect(envOverrideArgv[overrideHomeIdx + 2]).toBe('/tmp/home');

      // Avec SandboxManager.allowPath (équivalent programmatique de --add-dir)
      getSandboxManager().allowPath(addDirSymlink);
      const addCfg = new OSSandbox(await createSandboxConfigForMode('workspace-write', workspace)).getConfig();
      const addArgv = buildBubblewrapArgs('/bin/sh', ['-c', 'true'], addCfg);
      expect(addArgv).toEqual(expect.arrayContaining(['--bind', realAddDir, realAddDir]));
    });

    it('D2 sécurité : refuse /, $HOME entier, un parent de $HOME et tout chemin de secrets (direct ou par symlink)', () => {
      const fakeHome = path.join(qaRoot, 'isolated-home');
      const sshSecret = path.join(fakeHome, '.ssh');
      const cbSecret = path.join(fakeHome, '.codebuddy');
      fs.mkdirSync(sshSecret, { recursive: true });
      fs.mkdirSync(cbSecret, { recursive: true });
      const linkToSecret = path.join(qaRoot, 'lien-secret');
      fs.symlinkSync(sshSecret, linkToSecret);
      const linkToHome = path.join(qaRoot, 'lien-home');
      fs.symlinkSync(fakeHome, linkToHome);

      const io = { homedir: () => fakeHome };
      const platformRoots = process.platform === 'win32'
        ? [path.parse(workspace).root]
        : ['/', '/etc', '/tmp'];

      for (const forbidden of [...platformRoots, fakeHome, qaRoot, sshSecret, cbSecret, linkToSecret, linkToHome]) {
        const res = buildDefaultPolicy(workspace, io, [forbidden]);
        expect(res, `aurait dû refuser ${forbidden}`).toHaveProperty('error');
      }

      const isolatedHome = path.join(workspace, '.isolated-home');
      fs.mkdirSync(isolatedHome);
      const workspacePolicy = buildDefaultPolicy(workspace, { homedir: () => isolatedHome });
      expect(workspacePolicy).toHaveProperty('error');
    });

    it('D2 sécurité : un dossier ajouté ne rend jamais visible un chemin caché situé dessous', () => {
      const hiddenSkillDir = path.join(addDirReal, 'imported-skills-hidden');
      fs.mkdirSync(hiddenSkillDir, { recursive: true });
      const policy = buildDefaultPolicy(
        workspace,
        { env: { CODEBUDDY_IMPORTED_SKILL_ROOTS: hiddenSkillDir } },
        [addDirReal],
      );
      expect(policy).not.toHaveProperty('error');
      if ('error' in policy) throw new Error(policy.error);
      const argv = buildBwrapArgv(policy, ['/bin/true']);

      const realAddDir = fs.realpathSync(addDirReal);
      const realHidden = fs.realpathSync(hiddenSkillDir);
      const bindIdx = argv.findIndex((tok, idx) => tok === '--bind' && argv[idx + 1] === realAddDir);
      const hideIdx = argv.findIndex((tok, idx) => tok === '--tmpfs' && argv[idx + 1] === realHidden);
      expect(bindIdx).toBeGreaterThanOrEqual(0);
      expect(hideIdx).toBeGreaterThan(bindIdx);
    });
  });

  // Skip expliqué si l'hôte Linux ne dispose pas de bubblewrap utilisable (conteneur restreint sans userns).
  describe.skipIf(!bwrapAvailable)(
    `intégration réelle bwrap${bwrapAvailable ? '' : ` — ignoré : ${nativeProbe.bubblewrap.reason}`}`,
    () => {
      it('D5 : écrit dans le dossier de travail et dans node_modules/.vite-temp sans EROFS, tout en bloquant .git et .codebuddy', async () => {
        const writeRes = await executeInWorkspaceSandbox(
          'mkdir -p node_modules/.vite-temp && printf "export default {};\\n" > node_modules/.vite-temp/vitest.config.mjs && printf "ok-cwd\\n" > dans-cwd.txt',
          workspace,
          15_000,
        );
        expect(writeRes.available).toBe(true);
        expect(writeRes.result?.exitCode, writeRes.result?.stderr).toBe(0);
        expect(fs.readFileSync(path.join(workspace, 'dans-cwd.txt'), 'utf8')).toBe('ok-cwd\n');
        expect(fs.existsSync(path.join(workspace, 'node_modules', '.vite-temp', 'vitest.config.mjs'))).toBe(true);

        const metaRes = await executeInWorkspaceSandbox(
          'printf "pirate" > .git/config || printf "pirate" > .codebuddy/settings.json',
          workspace,
          15_000,
        );
        expect(metaRes.result?.exitCode).not.toBe(0);
        expect(fs.readFileSync(path.join(workspace, '.git', 'config'), 'utf8')).toBe('[core]\n');
        expect(fs.readFileSync(path.join(workspace, '.codebuddy', 'settings.json'), 'utf8')).toBe('{}');
      });

      it('D1b (critique) : mkdir -p hors de -d échoue au lieu de réussir en tmpfs puis disparaître, avec message clair (--add-dir)', async () => {
        const phantomDir = path.join(qaRoot, 'cree-hors-cwd', 'sous');
        const phantomFile = path.join(phantomDir, 'rapport.md');
        const tool = new BashTool();
        try {
          const res = await tool.execute(
            `mkdir -p "${phantomDir}" && echo rapport-fantome > "${phantomFile}" && cat "${phantomFile}"`,
            15_000,
            workspace,
          );
          expect(res.success).toBe(false);
          expect(fs.existsSync(phantomFile)).toBe(false);
          expect(fs.existsSync(path.join(qaRoot, 'cree-hors-cwd'))).toBe(false);
          expect(res.error).toContain('hors des dossiers inscriptibles');
          expect(res.error).toContain('--add-dir');
        } finally {
          tool.dispose();
        }
      });

      it('D1a : écriture dans un dossier existant hors de -d échoue avec message clair (chemin, hors des dossiers inscriptibles, --add-dir)', async () => {
        const targetFile = path.join(existingOutside, 'note.txt');
        const tool = new BashTool();
        try {
          const res = await tool.execute(`echo perdu > "${targetFile}"`, 15_000, workspace);
          expect(res.success).toBe(false);
          expect(fs.existsSync(targetFile)).toBe(false);
          expect(res.error).toContain(targetFile);
          expect(res.error).toContain('hors des dossiers inscriptibles');
          expect(res.error).toContain(`--add-dir ${existingOutside}`);
          expect(res.error).toMatch(/\/tmp.*brouillon éphémère/i);
          expect(res.error).not.toContain(`${path.resolve(workspace)}, /tmp)`);
        } finally {
          tool.dispose();
        }
      });

      it('Reprise 1 (bloquant) : un voisin qui crée .codebuddy/CODEBUDDY_MEMORY.md pendant une commande ne perd jamais ses fichiers et ne fait pas échouer la commande', async () => {
        const osCfg = await createSandboxConfigForMode('workspace-write', workspace);
        const sandbox = new OSSandbox(osCfg);
        const neighborMetaDir = path.join(workspace, 'projet-voisin', '.codebuddy');
        const neighborMemoryFile = path.join(neighborMetaDir, 'CODEBUDDY_MEMORY.md');

        const execPromise = sandbox.execShell('sleep 0.25 && printf "done\\n"');
        await new Promise((r) => setTimeout(r, 80));
        fs.mkdirSync(neighborMetaDir, { recursive: true });
        fs.writeFileSync(neighborMemoryFile, '# Mémoire importante du voisin\n');

        const res = await execPromise;
        expect(fs.existsSync(neighborMemoryFile)).toBe(true);
        expect(fs.readFileSync(neighborMemoryFile, 'utf8')).toBe('# Mémoire importante du voisin\n');
        expect(res.exitCode, res.stderr).toBe(0);
        expect(res.stdout).toBe('done\n');
      });

      it('Reprise 2 (bloquant) : la disparition concurrente d’un .codebuddy imbriqué entre buildBubblewrapArgs et bwrap n’échoue plus en ENOENT', async () => {
        const transientMeta = path.join(workspace, 'sous-test-concurrent', '.codebuddy');
        fs.mkdirSync(transientMeta, { recursive: true });
        const osCfg = new OSSandbox(await createSandboxConfigForMode('workspace-write', workspace)).getConfig();
        const argv = buildBubblewrapArgs('/bin/sh', ['-c', 'printf "sans-course\\n"'], osCfg);

        // Un worker voisin supprime son dossier temporaire juste avant l'appel système bwrap
        fs.rmSync(path.join(workspace, 'sous-test-concurrent'), { recursive: true, force: true });

        const proc = spawnSync('bwrap', argv, { encoding: 'utf8', timeout: 10_000 });
        expect(proc.status, proc.stderr).toBe(0);
        expect(proc.stdout).toBe('sans-course\n');
        expect(proc.stderr).not.toContain("Can't get type of source");
      });

      it('Reprise 3 (moyen) : HOME dans le bac pointe sur un dossier existant et inscriptible (mkdir -p $HOME/.cache réussit sans toucher au HOME hôte)', async () => {
        const hostCacheProbe = path.join(os.homedir(), '.cache', 'cb-bac-probe-ne-doit-pas-exister');
        fs.rmSync(hostCacheProbe, { recursive: true, force: true });
        const tool = new BashTool();
        try {
          const res = await tool.execute(
            'test -d "$HOME" && mkdir -p "$HOME/.cache/cb-bac-probe-ne-doit-pas-exister" && printf "ok-home-cache\\n" > "$HOME/.cache/cb-bac-probe-ne-doit-pas-exister/flag.txt" && cat "$HOME/.cache/cb-bac-probe-ne-doit-pas-exister/flag.txt"',
            15_000,
            workspace,
          );
          expect(res.success, res.error).toBe(true);
          expect(res.output).toContain('ok-home-cache');
          expect(fs.existsSync(hostCacheProbe)).toBe(false);
        } finally {
          tool.dispose();
        }
      });

      it('D2 : --add-dir permet l’écriture persistante via BashTool (après realpath) sans révéler un sous-chemin caché', async () => {
        const hiddenDir = path.join(addDirReal, 'secret-skill');
        fs.mkdirSync(hiddenDir, { recursive: true });
        fs.writeFileSync(path.join(hiddenDir, 'jeton.txt'), 'TOP_SECRET');
        process.env.CODEBUDDY_IMPORTED_SKILL_ROOTS = hiddenDir;
        setNativeSandboxAdditionalPaths([addDirSymlink]);

        const livrable = path.join(addDirReal, 'sous-dossier', 'RAPPORT.md');
        const tool = new BashTool();
        try {
          const res = await tool.execute(
            `mkdir -p "${path.dirname(livrable)}" && printf "LIVRE\\n" > "${livrable}"`,
            15_000,
            workspace,
          );
          expect(res.success, res.error).toBe(true);
          expect(fs.readFileSync(livrable, 'utf8')).toBe('LIVRE\n');

          // Hidden child inside --add-dir must remain invisible and unwritable
          const leakAttempt = spawnSync('true');
          expect(leakAttempt.status).toBe(0);
          const hiddenCheck = await executeInWorkspaceSandbox(
            `cat "${path.join(hiddenDir, 'jeton.txt')}" || printf "bad" > "${path.join(hiddenDir, 'pwn.txt')}"`,
            workspace,
            15_000,
          );
          expect(hiddenCheck.result?.exitCode).not.toBe(0);
          expect(hiddenCheck.result?.stdout).not.toContain('TOP_SECRET');
          expect(fs.existsSync(path.join(hiddenDir, 'pwn.txt'))).toBe(false);
        } finally {
          tool.dispose();
        }
      });
    },
  );
});
