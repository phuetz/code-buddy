/**
 * A folder can carry two names: Windows 8.3 (`RUNNER~1`, the temporary folder of
 * GitHub), another letter case on macOS. Only the native call returns the full
 * one. The short name is simulated here, so every platform exercises the guards.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkUserDenyRules, resetDenyGuardCache } from '../../src/security/bash-allowlist/deny-guard.js';
import { importedSkillRoots } from '../../src/security/imported-skill-roots.js';
import { resolveSessionDirectory } from '../../src/tools/bash/directory-boundary.js';
import { findImportedScriptHits } from '../../src/tools/bash/imported-skill-guard.js';
import { LintProjectTool } from '../../src/tools/lint-project-tool.js';
import { FormatProjectTool } from '../../src/tools/format-project-tool.js';
import { GitTool } from '../../src/tools/git-tool.js';
import { captureOperatorOnlyEnv, resetOperatorOnlyEnvSnapshot } from '../../src/security/operator-env-snapshot.js';
import { createUserDataScope } from '../../src/security/user-data-scope.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { initializeGitFixture } from '../helpers/git-fixture.js';
import { directoryLink } from '../setup/platform-fixtures.js';

const original = fs.realpathSync.native;
let base: string;
let short: string;
let full: string;

beforeEach(() => {
  base = original(fs.mkdtempSync(path.join(os.tmpdir(), 'short-names-')));
  short = path.join(base, 'WORKSP~1');
  full = path.join(base, 'workspace-full-name');
  // Two real folders with the same content: each name reads the same files.
  for (const dir of [short, full]) fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  vi.spyOn(fs.realpathSync, 'native').mockImplementation(((target: string) =>
    original(target).replace('WORKSP~1', 'workspace-full-name')) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  resetOperatorOnlyEnvSnapshot();
  vi.unstubAllEnvs();
  resetDenyGuardCache();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('a folder opened under its short name', () => {
  it('lets the session move inside, and keeps the spelling it was opened with', () => {
    expect(resolveSessionDirectory('cd sub', short, short)).toEqual({ target: path.join(short, 'sub'), inside: true });
    expect(resolveSessionDirectory('cd .', short, short)).toEqual({ target: short, inside: true });
    expect(resolveSessionDirectory('cd ..', path.join(short, 'sub'), short)).toEqual({ target: short, inside: true });
  });

  it('still refuses to leave it', () => {
    expect(resolveSessionDirectory('cd ..', short, short).inside).toBe(false);
    fs.mkdirSync(path.join(base, 'workspace-full-name-2'));
    expect(resolveSessionDirectory('cd ../workspace-full-name-2', short, short).inside).toBe(false);
  });

  it('still moves on a volume where the native call fails', () => {
    vi.mocked(fs.realpathSync.native).mockImplementation((() => { throw new Error('EINVAL'); }) as never);
    expect(resolveSessionDirectory('cd sub', short, short)).toEqual({ target: path.join(short, 'sub'), inside: true });
    expect(resolveSessionDirectory('cd ..', short, short).inside).toBe(false);
  });

  it('applies a deny rule bound to either name', () => {
    vi.stubEnv('CODEBUDDY_HOME', path.join(base, 'home'));
    fs.mkdirSync(path.join(base, 'home'));
    for (const [rule, cwd] of [[short, full], [full, short], [short, path.join(short, 'sub')], [full, path.join(short, 'sub')]] as const) {
      fs.writeFileSync(path.join(base, 'home', 'exec-approvals.json'), JSON.stringify({ patterns: [
        { id: '1', pattern: 'git log', type: 'prefix', decision: 'deny', enabled: true, cwd: rule },
      ] }));
      resetDenyGuardCache();
      expect(checkUserDenyRules('git log --stat', cwd).denied, `${rule} | ${cwd}`).toBe(true);
      expect(checkUserDenyRules('git log --stat', base).denied, `${rule} | parent`).toBe(false);
    }
  });

  it('protects an imported skill whichever name the root and the command use', () => {
    for (const dir of [short, full]) {
      const scripts = path.join(dir, 'imported-probe', 'scripts');
      fs.mkdirSync(scripts, { recursive: true });
      fs.writeFileSync(path.join(scripts, 'run.sh'), 'echo hi\n');
    }
    for (const [root, cited] of [[short, short], [short, full], [full, short], [full, full]] as const) {
      const env = { ...process.env, CODEBUDDY_IMPORTED_SKILL_ROOTS: root };
      expect(importedSkillRoots(env)).toEqual(expect.arrayContaining([root, full]));
      const file = path.join(cited, 'imported-probe', 'scripts', 'run.sh').split(path.sep).join('/');
      const hits = findImportedScriptHits(`bash ${file}`, base, [], env);
      expect(hits.some(hit => !hit.allowed && hit.file.endsWith('run.sh')), `${root} | ${cited}`).toBe(true);
    }
  });
});

describe('project diagnostics under a short name', () => {
  it.each(['eslint', 'prettier'])('checks %s reports against the launch directory', async name => {
    const pkg = path.join(full, 'node_modules', name);
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'cli.cjs' }));
    for (const dir of [short, full]) {
      fs.writeFileSync(path.join(dir, 'visible.ts'), '');
      fs.symlinkSync(base, path.join(dir, 'outside'), directoryLink);
    }
    const script = `
      const names = ['visible.ts', 'prod.env', 'outside/other.ts', '../sibling.ts']
        .map(file => require('node:path').resolve(file));
      ${name === 'eslint'
        ? 'console.log(JSON.stringify(names.map(filePath => ({ filePath, errorCount: 1 }))))'
        : 'for (const file of names) console.log("[warn] " + file)'}
      process.exitCode = 1;
    `;
    fs.writeFileSync(path.join(pkg, 'cli.cjs'), script);
    const tool = name === 'eslint' ? new LintProjectTool() : new FormatProjectTool();
    const result = await tool.execute({ root: short });
    expect(result.data).toMatchObject({
      root: short,
      files: name === 'eslint' ? [{ filePath: 'visible.ts', errors: 1 }] : [path.join(full, 'visible.ts')],
    });
    expect(result.output).not.toMatch(/prod\.env|other\.ts|sibling\.ts/);
  });
});

describe('Git discovery under a short name', () => {
  it('stops at the native ceiling even when Git starts below the short name', async () => {
    initializeGitFixture(base);
    const alias = path.join(base, 'alias');
    fs.symlinkSync(full, alias, directoryLink);
    const tool = new GitTool(path.join(short, 'sub'));
    expect(await tool.isGitRepo()).toBe(true);
    vi.stubEnv('GIT_CEILING_DIRECTORIES', alias);
    expect(await tool.isGitRepo()).toBe(false);
  });

  it.each(['short', 'full'])('keeps the identity veto of an include bound to the %s name', async kind => {
    const home = path.join(base, 'home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'profile'), '[user]\nemail = included@example.invalid\n');
    const gitdir = path.join(kind === 'short' ? short : full, '.git').split(path.sep).join('/');
    fs.writeFileSync(path.join(home, '.gitconfig'),
      '[user]\nname = Test User\nemail = test@example.invalid\n' +
      `[includeIf "gitdir:${gitdir}"]\npath = profile\n`);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('GIT_CONFIG_GLOBAL', undefined);
    for (const role of ['AUTHOR', 'COMMITTER']) {
      for (const field of ['NAME', 'EMAIL', 'DATE']) vi.stubEnv(`GIT_${role}_${field}`, undefined);
    }
    captureOperatorOnlyEnv();
    for (const dir of [short, full]) {
      initializeGitFixture(dir);
      fs.writeFileSync(path.join(dir, 'edit.js'), 'next\n');
      execFileSync('git', ['add', 'edit.js'], { cwd: dir });
    }
    vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
    const result = await new GitTool(short).commit('change');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Git identity mismatch');
  });

  it('refuses a coding scan of HOME through its short name', () => {
    vi.stubEnv('HOME', full);
    vi.stubEnv('USERPROFILE', full);
    expect(() => createUserDataScope(short, 'Fix calc.js')).toThrow('project directory');
  });

  it('lists ignored data from the native subdirectory but returns the original spelling', () => {
    initializeGitFixture(full);
    vi.stubEnv('GIT_CEILING_DIRECTORIES', base);
    vi.stubEnv('CODEBUDDY_USER_DATA_SCAN_LIMIT', '3');
    for (const dir of [short, full]) {
      const sub = path.join(dir, 'sub');
      fs.writeFileSync(path.join(sub, '.gitignore'), 'cache/\n');
      fs.mkdirSync(path.join(sub, 'cache'));
      for (const name of ['a.js', 'b.js', 'data.csv']) fs.writeFileSync(path.join(sub, 'cache', name), '');
    }
    // A fallback walk would exceed the limit. Git can skip the ignored scripts.
    const root = path.join(short, 'sub');
    expect(createUserDataScope(root, 'Fix calc.js')).toMatchObject({
      root, paths: [path.join(root, 'cache', 'data.csv')],
    });
  });
});
