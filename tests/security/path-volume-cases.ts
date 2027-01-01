import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecPolicy } from '../../src/sandbox/execpolicy.js';
import * as sandbox from '../../src/sandbox/os-sandbox.js';
import * as rg from '../../src/utils/ripgrep-path.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { isConfinedTarget } from '../../src/agent/workspace-confine.js';
import { instructionFileRefusal } from '../../src/context/instruction-file-guard.js';
import { workspaceFileRefusal } from '../../src/security/workspace-file-policy.js';
import { pathBoundaryOf } from '../../src/security/permission-modes.js';
import { TrustFolderManager } from '../../src/security/trust-folders.js';
import { isGlobalConfigDir, isProjectConfigTrusted } from '../../src/security/project-trust-policy.js';
import { WorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { canonicalViaExistingAncestor } from '../../src/security/protected-project-paths.js';
import { projectFile, projectToolCommand } from '../../src/security/project-tool.js';
import { projectRootFor } from '../../src/security/project-file.js';
import { isUnsafeSandboxRoot } from '../../src/security/native-sandbox.js';
import { SandboxManager } from '../../src/security/sandbox.js';
import { classifySecretPath } from '../../src/security/secret-files.js';
import { analyzeShellCommand, refusedByRule } from '../../src/security/command-analysis.js';
import { armImplementationTestLock, disarmImplementationTestLock, matchesImplementationTestLock } from '../../src/security/implementation-test-lock.js';
import { writeGuardRefusal } from '../../src/security/write-guard.js';
import { decision, edit, policy } from './path-decision-cases.js';

// A finite directory, not a platform-wide assumption. JS keeps the name
// supplied by the caller. Only native returns the directory entry's spelling.
export function volumeCases(platform: 'win32' | 'darwin') {
  const host = process.platform;
  const win = platform === 'win32';
  const base = win ? 'C:\\Dev' : '/Volumes/Dev';
  const root = path.join(base, 'Proj'), other = path.join(base, 'PROJ');
  const target = path.join(other, 'new.txt');
  const home = os.homedir();
  const skills = path.join(home, '.codebuddy', 'skills');
  const differentHome = path.join(path.dirname(home), path.basename(home).toUpperCase());
  const dir = fs.statSync(process.cwd());
  const file = fs.statSync(process.execPath);
  const lstat = fs.lstatSync, realpath = fs.realpathSync, native = realpath.native;
  const absent = os.tmpdir() + (host === 'win32' ? '\\' : '/') + 'absent-volume-fixture';
  for (const sensitive of [true, false]) describe(platform + (sensitive ? ' sensitive' : ' insensitive'), () => {
    const id = 'V' + (win ? 'W' : 'M') + (sensitive ? 'S' : 'I') + '-';
    const inside = sensitive ? 'deny' : 'allow';
    const entries = [path.parse(root).root, base, root, path.join(root, 'src'), path.join(root, 'readme.md'),
      home, skills, path.join(root, 'test.ts')];
    if (sensitive) entries.push(other, path.join(root, 'SRC'), path.join(root, 'README.MD'), path.join(other, 'test.ts'),
      differentHome, path.join(home, '.codebuddy', 'SKILLS'));
    const nameOf = (p: string) => entries.find(e => sensitive ? e === p : e.toLowerCase() === p.toLowerCase());
    const simulated = (p: string) => typeof p === 'string' && (p.toLowerCase() === path.parse(root).root.toLowerCase() ||
      p.toLowerCase().startsWith(base.toLowerCase()) || p.toLowerCase().startsWith(home.toLowerCase()));
    let link: string | undefined, unreadable: string | undefined;
    beforeEach(() => {
      link = unreadable = undefined;
      Object.defineProperty(process, 'platform', { value: platform });
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      // The host's own profile (C:\...) would read as a name inside the simulated project.
      vi.stubEnv('CODEBUDDY_HOME', path.join(home, '.codebuddy'));
      if (win) vi.stubEnv('ComSpec', 'C:\\mock\\pwsh.exe');
      let rootVisits = 0;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((p: string, opts?: fs.StatSyncOptions) => {
        if (p === unreadable) throw new Error('unreadable');
        if (p === link) return { ...file, isSymbolicLink: () => true };
        if (p === '/Volumes') return dir;
        if (!simulated(p)) return lstat(p, opts);
        // The historical write walker could stay forever at the drive root.
        if (p === path.parse(root).root && ++rootVisits > 50) throw new RangeError('ancestor loop');
        const entry = nameOf(p);
        if (!entry) return lstat(absent, opts); // actual ENOENT, or undefined for throwIfNoEntry:false
        return /\.(md|ts)$/i.test(entry) ? file : dir;
      }) as never);
      const js = (p: string) => {
        if (!simulated(p)) return realpath(p);
        return nameOf(p) ? p : realpath(absent);
      };
      Object.assign(vi.spyOn(fs, 'realpathSync').mockImplementation(js as never), {
        native: (p: string) => simulated(p) ? nameOf(p) ?? native(absent) : native(p),
      });
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: host });
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      vi.unstubAllEnvs();
    });

    function shell(action: 'deny' | 'allow', dirs: 'allowedDirs' | 'deniedDirs') {
      const policy = new ExecPolicy({ defaultAction: action === 'deny' ? 'allow' : 'deny' });
      policy.addRule({ name: 'scope', pattern: 'probe', action, priority: 100, enabled: true,
        constraints: { [dirs]: [root] } });
      return policy.evaluate('probe', [], other).action;
    }
    decision(id + 'exec-grant', inside, () => shell('allow', 'allowedDirs'));
    decision(id + 'exec-exception', 'deny', () => shell('deny', 'deniedDirs'));
    decision(id + 'exec-deny', 'deny', () => shell('deny', 'allowedDirs'));
    decision(id + 'exec-exclude', 'deny', () => shell('allow', 'deniedDirs'));
    decision(id + 'policy-grant', 'deny', () => policy('SRC/a', 'src/*', 'allow'));
    decision(id + 'policy-exception', 'deny', () => policy('SRC/a', 'src/*', 'deny', true));
    decision(id + 'policy-exclude', 'deny', () => policy('SRC/a', 'src/*', 'allow', true));
    decision(id + 'policy-deny', 'deny', () => policy('SRC/a', 'src/*', 'deny'));
    decision(id + 'policy-literal', 'deny', () => policy('app (x86)/a', 'app (x86)/*', 'allow'));
    decision(id + 'edit-grant', 'ask', () => edit(root, 'SRC/a', 'src/**', 'allow'));
    decision(id + 'edit-name', 'ask', () => edit(root, 'README.MD', 'readme.md', 'allow'));
    decision(id + 'edit-exception', 'deny', () => edit(root, 'SRC/a', '**,!src/**'));
    decision(id + 'edit-exclude', 'ask', () => edit(root, 'SRC/a', '**,!src/**', 'allow'));
    decision(id + 'edit-deny', 'deny', () => edit(root, 'SRC/a', 'src/**'));
    decision(id + 'edit-future', 'ask', () => edit(root, 'New/a', 'new/**', 'allow'));
    decision(id + 'edit-new', 'allow', () => edit(root, 'new/a', 'new/**', 'allow'));
    decision(id + 'edit-new-deny', 'deny', () => edit(root, 'New/a', 'new/**'));
    decision(id + 'edit-new-exception', 'deny', () => edit(root, 'New/a', '**,!new/**'));
    decision(id + 'edit-same', 'allow', () => edit(other, 'src/a', 'src/**', 'allow'));
    decision(id + 'policy-same', 'allow', () => policy('src/a', 'src/*', 'allow'));
    decision(id + 'policy-other-cwd', 'allow', () => {
      vi.mocked(process.cwd).mockReturnValue(other);
      return policy('src/a', 'src/*', 'allow');
    });
    if (win && !sensitive) decision(id + 'lower-drive', 'allow', () => {
      const cwd = 'c:\\dev\\proj';
      vi.mocked(process.cwd).mockReturnValue(cwd);
      return workspaceFileRefusal(path.join(root, 'test.ts'), 'read', cwd) ? 'deny' : policy('src/a', 'src/*', 'allow');
    });

    if (sensitive) describe('B1 active environment', () => {
      const bin = (env: string) => path.join(env, win ? 'Scripts' : 'bin');
      const pytest = (env: string) => path.join(bin(env), win ? 'pytest.exe' : 'pytest');
      const target = path.join(root, 'rogue');
      entries.push(bin(root), bin(other), target);
      function activate(env: string) {
        vi.stubEnv('VIRTUAL_ENV', env);
        vi.stubEnv('PATH', bin(env));
        vi.stubEnv('PATHEXT', '.exe');
        vi.stubEnv('CONDA_PREFIX', undefined);
        vi.spyOn(fs, 'existsSync').mockImplementation(p => p === bin(env));
        link = pytest(env);
        vi.spyOn(fs, 'accessSync').mockImplementation(p => { if (p !== link) throw new Error('missing'); });
        vi.spyOn(fs, 'statSync').mockReturnValue(file);
        vi.spyOn(fs, 'readlinkSync').mockReturnValue(target);
      }
      it('refuses pytest linked into the project from its case sibling', () => {
        activate(other);
        expect(() => projectToolCommand(root, ['pytest'])).toThrow(/Install pytest/);
        expect(fs.readlinkSync).toHaveBeenCalledWith(pytest(other));
      });
      it('requires a readable path even for an active environment in the project', () => {
        activate(root);
        expect(projectToolCommand(root, ['pytest'])).toEqual([pytest(root)]);
        unreadable = bin(root);
        expect(() => projectToolCommand(root, ['pytest'])).toThrow(/Install pytest/);
      });
    });
    decision(id + 'read', inside, () => workspaceFileRefusal(target, 'read', root) ? 'deny' : 'allow');
    decision(id + 'write', inside, () => {
      try { return workspaceFileRefusal(target, 'write', root) ? 'deny' : 'allow'; }
      catch (error) {
        if (error instanceof RangeError && error.message === 'ancestor loop') return 'loop';
        throw error;
      }
    });
    decision(id + 'mcp', inside, () => isConfinedTarget(root, target) ? 'allow' : 'deny');
    decision(id + 'mode', inside, () => pathBoundaryOf([target], root) === 'outside' ? 'deny' : 'allow');
    decision(id + 'trust', inside, () => {
      const read = fs.readFileSync;
      vi.spyOn(fs, 'readFileSync').mockImplementation(((file, options) =>
        file === path.join(home, '.codebuddy', 'trusted-projects.json')
          ? JSON.stringify({ folders: [root] }) : read(file, options)) as typeof read);
      syncBuiltinESMExports();
      expect(isProjectConfigTrusted(root, {})).toBe(true);
      expect(isProjectConfigTrusted(other, {})).toBe(!sensitive);
      const manager = new TrustFolderManager();
      manager.setEnforcement(true);
      if (!manager.trustSessionFolder(root)) throw new Error('test root not trusted');
      vi.mocked(process.cwd).mockReturnValue(base + path.sep + 'unrelated');
      return manager.isTrusted(target) ? 'allow' : 'deny';
    });
    decision(id + 'instructions', inside, () => instructionFileRefusal(target, root, false) ? 'deny' : 'allow');
    decision(id + 'isolation', inside, () => {
      const strict = new WorkspaceIsolation({ workspaceRoot: root, strictMode: true });
      const scoped = strict.sessionScope(other, other);
      expect(scoped(() => strict.isWorkspaceWrite(path.join(root, 'test.ts')))).toBe(!sensitive);
      const allowed = new WorkspaceIsolation({ workspaceRoot: path.join(base, 'unrelated'), additionalAllowedPaths: [root] });
      expect(allowed.validatePath(path.join(root, 'test.ts')).valid).toBe(true);
      // A whitelist grant requires the explicit spelling, even for an alias.
      expect(allowed.validatePath(path.join(other, 'test.ts')).valid).toBe(false);
      return strict.isWorkspaceWrite(target) ? 'allow' : 'deny';
    });
    decision(id + 'protected', 'deny', () => writeGuardRefusal({ workspaceRoots: [root],
      resolvedPath: path.join(other, '.GIT', 'config'), access: 'write' }) ? 'deny' : 'allow');
    decision(id + 'grep', inside, async () => {
      vi.spyOn(rg, 'getRipgrepPath').mockReturnValue(process.execPath);
      const exec = vi.fn(async () => ({ exitCode: 0, stdout: 'probe', stderr: '', sandboxed: true }));
      vi.spyOn(sandbox, 'createSandboxForMode').mockResolvedValue({ updateConfig: vi.fn(), exec } as never);
      const tool = Object.create(BashTool.prototype) as BashTool;
      Object.assign(tool, { currentDirectory: root, sessionWorkspaceRoot: root });
      const result = await tool.grep('probe', other);
      if (result.success && exec.mock.calls.length === 1) return 'allow';
      if (result.error?.includes('outside') && !exec.mock.calls.length) return 'deny';
      throw new Error(result.error ?? 'search did not reach the checked operand');
    });
    decision(id + 'ancestor', 'exact', () =>
      canonicalViaExistingAncestor(path.join(other, 'New', 'file')) === path.join(sensitive ? other : root, 'New', 'file')
        ? 'exact' : 'wrong');
    decision(id + 'project-file', inside, () => {
      const stat = fs.statSync;
      vi.spyOn(fs, 'statSync').mockImplementation(((p: string, opts?: fs.StatSyncOptions) => {
        if (!simulated(p)) return stat(p, opts);
        const entry = nameOf(p);
        if (!entry) return stat(absent, opts);
        return /\.(md|ts)$/i.test(entry) ? file : dir;
      }) as never);
      try { projectFile(root, path.join(other, 'test.ts')); return 'allow'; }
      catch (error) {
        if (String(error).includes('Only a file of the project')) return 'deny';
        throw error;
      }
    });
    decision(id + 'project-policy', 'deny', () =>
      projectRootFor(path.join(root, '.CODEBUDDY', 'config.toml'), 'config.toml') ? 'deny' : 'allow');
    decision(id + 'block-home', 'deny', () => isUnsafeSandboxRoot(differentHome, home) ? 'deny' : 'allow');
    decision(id + 'sandbox', 'deny', () =>
      new SandboxManager({ blockedPaths: [root] }).checkRestrictions('cat ' + other, root).valid ? 'allow' : 'deny');
    decision(id + 'secret', 'deny', () =>
      classifySecretPath(path.join(differentHome, '.SSH', 'config'), root, { platform }).secret ? 'deny' : 'allow');
    decision(id + 'command', 'deny', () =>
      refusedByRule(['cat', 'src/a'], analyzeShellCommand('cat SRC/a', root, 'sh')) ? 'deny' : 'allow');
    decision(id + 'lock', 'deny', () => {
      armImplementationTestLock(root);
      const existing = path.join(other, 'Tests', 'a.ts');
      const exists = fs.existsSync;
      vi.spyOn(fs, 'existsSync').mockImplementation(file => file === existing || exists(file));
      try {
        expect(matchesImplementationTestLock('Tests/a.ts')).toBe(true);
        const refusal = writeGuardRefusal({ workspaceRoots: [root], resolvedPath: existing, access: 'write' });
        return refusal?.reason === 'implementation_test_lock' ? 'deny' : 'allow';
      }
      finally { disarmImplementationTestLock(); }
    });
    decision(id + 'skills', 'deny', () => new TrustFolderManager()
        .isReadableSkillsPath(path.join(home, '.codebuddy', 'SKILLS', 'a')) ? 'allow' : 'deny');
    decision(id + 'skills-exact', 'allow', () => new TrustFolderManager()
      .isReadableSkillsPath(path.join(skills, 'a')) ? 'allow' : 'deny');
    decision(id + 'home', inside, () => isGlobalConfigDir(differentHome) ? 'allow' : 'deny');
  });
}
