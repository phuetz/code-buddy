/**
 * Real projects larger than the former fixed 20 000-entry scan: a Python
 * project whose `.venv/` is ignored by Git, a front-end project with tracked
 * assets, and the same layouts outside Git. Data files stay protected.
 */
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUserDataScope, userDataScanLimit, withUserDataScope } from '../../src/security/user-data-scope.js';
import { writeGuardRefusal } from '../../src/security/write-guard.js';
import {
  captureOperatorOnlyEnv,
  resetOperatorOnlyEnvSnapshot,
  restoreOperatorOnlyEnv,
} from '../../src/security/operator-env-snapshot.js';

const query = 'Fix calc.js so add(a, b) returns a + b.';
const LARGE = 21_000;
let base: string;
let root: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

function write(relative: string, content = ''): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** `count` files spread over directories of 100 entries. */
function fill(prefix: string, count: number, extension: string): void {
  for (let index = 0; index < count; index++) {
    if (index % 100 === 0) fs.mkdirSync(path.join(root, prefix, `d${index / 100}`), { recursive: true });
    fs.writeFileSync(path.join(root, prefix, `d${Math.floor(index / 100)}`, `f${index}${extension}`), '');
  }
}

function writeRefused(relative: string, scope: ReturnType<typeof createUserDataScope>): boolean {
  return withUserDataScope(scope, () =>
    writeGuardRefusal({ resolvedPath: path.join(scope.root, relative), workspaceRoots: [scope.root], access: 'write' }) !== null);
}

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-data-scope-large-')));
  root = path.join(base, 'project');
  fs.mkdirSync(root);
  // A non-repository fixture must not discover a repository above the temporary directory.
  vi.stubEnv('GIT_CEILING_DIRECTORIES', base);
  vi.stubEnv('GIT_CONFIG_GLOBAL', undefined);
  vi.stubEnv('CODEBUDDY_USER_DATA_SCAN_LIMIT', '');
  write('calc.js', 'export function add(a, b) { return a - b; }\n');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('user-data scope on large real projects', () => {
  it.each(['win32', 'linux', 'darwin'] as const)('filters Git redirects before listing files on %s', platform => {
    const mixed = { git_dir: 'other', Git_Index_File: 'other', git_work_tree: 'other',
      git_optional_locks: '1', Git_Terminal_Prompt: '1', Git_Config_Count: '1',
      git_config_key_0: 'core.worktree', git_config_value_0: 'other', Git_Config_Parameters: 'other',
      git_config_global: 'other', Git_Config_System: 'other', Git_Glob_Pathspecs: '1',
      Git_Ceiling_Directories: 'other', Git_Exec_Path: 'other' };
    const original = process.env;
    const host = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    const list = vi.spyOn(childProcess, 'execFileSync').mockReturnValue('');
    try {
      syncBuiltinESMExports();
      process.env = { ...mixed, GIT_DIR: 'other', GIT_CONFIG_COUNT: '1', GIT_CONFIG_NOSYSTEM: '0',
        GIT_CONFIG_KEY_0: 'core.worktree', GIT_CONFIG_VALUE_0: 'other', GIT_CONFIG_GLOBAL: 'other',
        GIT_CONFIG_PARAMETERS: 'other', GIT_CONFIG_SYSTEM: 'other',
        GIT_GLOB_PATHSPECS: '1', GIT_CEILING_DIRECTORIES: base, github_url: 'keep' };
      createUserDataScope(root, query);
      expect(list).toHaveBeenCalledTimes(3);
      for (const [, , options] of list.mock.calls) {
        expect(options?.env).toEqual({ ...(platform === 'win32' ? {} : mixed),
          GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: fs.realpathSync.native(base), github_url: 'keep' });
      }
    } finally {
      process.env = original;
      host.mockRestore();
      list.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each(['count', 'parameters', 'global', 'glob'])('keeps untracked and ignored data with inherited Git %s', kind => {
    git(root, 'init', '--quiet');
    write('.gitignore', 'private/\n');
    write('mesures.csv');
    write('private/clients.csv');
    fill('private', 12, '.js');
    // A fallback walk would exceed this limit, unlike Git's ignored-data pass.
    vi.stubEnv('CODEBUDDY_USER_DATA_SCAN_LIMIT', '6');
    if (kind === 'count') {
      vi.stubEnv('GIT_CONFIG_COUNT', 'invalid');
    } else if (kind === 'parameters') {
      vi.stubEnv('GIT_CONFIG_PARAMETERS', "'unterminated");
    } else if (kind === 'global') {
      const config = path.join(base, 'global');
      fs.writeFileSync(config, '[invalid\n');
      vi.stubEnv('GIT_CONFIG_GLOBAL', config);
    } else {
      vi.stubEnv('GIT_GLOB_PATHSPECS', '1');
    }
    // Prove the inherited setting really breaks the Git command under test.
    expect(() => git(root, '--literal-pathspecs', 'ls-files', '--others', '--ignored', '--exclude-standard', '--', 'private')).toThrow();

    const scope = createUserDataScope(root, query);
    for (const file of ['mesures.csv', 'private/clients.csv']) {
      expect(scope.paths).toContain(path.join(root, file));
      expect(writeRefused(file, scope)).toBe(true);
    }
  });

  it.each(['global', 'XDG', 'local'])('counts files ignored only via %s exclusions and protects their data', kind => {
    git(root, 'init', '--quiet');
    write('exports/clients.csv');
    fill('exports', 12, '.js');
    vi.stubEnv('HOME', base);
    vi.stubEnv('XDG_CONFIG_HOME', base);
    const excludes = kind === 'XDG' ? path.join(base, 'git', 'ignore') : path.join(base, 'custom');
    fs.mkdirSync(path.dirname(excludes), { recursive: true });
    fs.writeFileSync(excludes, 'exports/\n');
    if (kind !== 'XDG') {
      git(root, 'config', kind === 'global' ? '--global' : '--local', 'core.excludesFile', excludes);
    }
    git(root, 'check-ignore', '--quiet', 'exports/clients.csv');

    const scope = createUserDataScope(root, query);
    expect(scope.paths).toContain(path.join(root, 'exports', 'clients.csv'));
    expect(writeRefused('exports/clients.csv', scope)).toBe(true);
    vi.stubEnv('CODEBUDDY_USER_DATA_SCAN_LIMIT', '6');
    expect(() => createUserDataScope(root, query)).toThrow(/project scan limit exceeded/);
  });

  it.skipIf(process.platform === 'win32')('honours safe.directory for Git ownership checks before listing', () => {
    git(root, 'init', '--quiet');
    write('.gitignore', 'out/\n');
    write('clients.csv');
    fill('out', 12, '.js');
    vi.stubEnv('CODEBUDDY_USER_DATA_SCAN_LIMIT', '6');
    vi.stubEnv('HOME', base);
    vi.stubEnv('XDG_CONFIG_HOME', base);
    vi.stubEnv('LC_ALL', 'C');
    // Set Git's own test switch AFTER the inherited GIT_* filter. The shim
    // forwards every argument and the remaining environment to the real Git.
    fs.writeFileSync(path.join(base, 'git'), '#!/bin/sh\nexport PATH="${PATH#*:}" GIT_TEST_ASSUME_DIFFERENT_OWNER=1\nexec git "$@"\n', { mode: 0o700 });
    vi.stubEnv('PATH', base + path.delimiter + process.env.PATH);
    const list = () => execFileSync('git', ['ls-files'], { cwd: root, stdio: 'pipe' });
    fs.writeFileSync(path.join(base, '.gitconfig'), '[safe]\n\tdirectory =\n');
    expect(list).toThrow(/dubious ownership/);
    expect(() => createUserDataScope(root, query)).toThrow(/project scan limit exceeded/);
    git(base, 'config', '--global', '--add', 'safe.directory', root);
    expect(list).not.toThrow();
    expect(createUserDataScope(root, query).paths).toEqual([path.join(root, 'clients.csv')]);
  });

  it('ignores a local core.worktree pointing at an empty directory', () => {
    git(root, 'init', '--quiet');
    write('clients.csv');
    const empty = path.join(base, 'empty');
    fs.mkdirSync(empty);
    git(root, 'config', 'core.worktree', empty);
    expect(execFileSync('git', ['ls-files', '--others'], { cwd: root, encoding: 'utf8' })).toBe('');
    const scope = createUserDataScope(root, query);
    expect(scope.paths).toContain(path.join(root, 'clients.csv'));
    expect(writeRefused('clients.csv', scope)).toBe(true);
  });

  it('visits an embedded repository under an ignored directory', () => {
    git(root, 'init', '--quiet');
    write('.gitignore', 'private/\n');
    write('private/subrepo/clients.csv');
    git(path.join(root, 'private', 'subrepo'), 'init', '--quiet');
    const scope = createUserDataScope(root, query);
    expect(scope.paths).toContain(path.join(root, 'private', 'subrepo', 'clients.csv'));
    expect(writeRefused('private/subrepo/clients.csv', scope)).toBe(true);
  });

  it.each(['linked worktree', 'submodule'])('keeps tracked and untracked data in a %s', kind => {
    git(root, 'init', '--quiet');
    write('tracked.csv');
    git(root, 'add', 'tracked.csv');
    git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed');
    const tree = path.join(base, 'tree');
    if (kind === 'linked worktree') {
      git(root, 'worktree', 'add', '-q', '--detach', tree);
    } else {
      git(base, 'init', '--quiet');
      git(base, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', root, 'tree');
    }
    fs.writeFileSync(path.join(tree, 'clients.csv'), '');
    expect(fs.statSync(path.join(tree, '.git')).isFile()).toBe(true);
    if (kind === 'submodule') {
      expect(createUserDataScope(base, query).paths).toContain(path.join(tree, 'clients.csv'));
    }
    // A fallback walk would also count the .git file.
    vi.stubEnv('CODEBUDDY_USER_DATA_SCAN_LIMIT', '2');
    const scope = createUserDataScope(tree, query);
    for (const name of ['tracked.csv', 'clients.csv']) {
      expect(scope.paths).toContain(path.join(tree, name));
      expect(writeRefused(name, scope)).toBe(true);
    }
  });

  it('protects long untracked and ignored paths with global core.longpaths', () => {
    git(root, 'init', '--quiet');
    vi.stubEnv('HOME', base);
    git(root, 'config', '--global', 'core.longpaths', 'true');
    write('.gitignore', 'out/\n');
    const deep = 'long-directory/'.repeat(18);
    const files = [deep + 'clients.csv', 'out/' + deep + 'clients.csv'];
    for (const file of files) write(file);
    vi.stubEnv('CODEBUDDY_USER_DATA_SCAN_LIMIT', '6');
    const scope = createUserDataScope(root, query);
    for (const file of files) expect(scope.paths).toContain(path.join(root, file));
  });

  it('Python project: a .venv ignored by Git is not visited, untracked data stays protected', () => {
    git(root, 'init', '--quiet');
    write('.gitignore', '.venv/\n');
    fill('.venv/lib/python3.12/site-packages', LARGE, '.py');
    write('.venv/lib/python3.12/site-packages/pkg-1.0.dist-info/entry_points.txt', '[console_scripts]\n');
    write('mesures.csv', 'jour,valeur\n1,2\n');

    const scope = createUserDataScope(root, query);
    expect(scope.paths).toContain(path.join(root, 'mesures.csv'));
    expect(scope.paths.some(file => file.includes(`${path.sep}.venv${path.sep}`))).toBe(false);
    expect(writeRefused('mesures.csv', scope)).toBe(true);
    expect(writeRefused('calc.js', scope)).toBe(false);
  }, 120_000);

  it('front-end project: 21 000 tracked assets are scanned and a tracked data file stays protected', () => {
    git(root, 'init', '--quiet');
    fill('public/icons', LARGE, '.svg');
    write('data/clients.csv', 'nom,ville\nA,B\n');
    git(root, 'add', '--all');

    const scope = createUserDataScope(root, query);
    expect(scope.paths).toEqual([path.join(root, 'data', 'clients.csv')]);
    expect(writeRefused('data/clients.csv', scope)).toBe(true);
    expect(writeRefused('calc.js', scope)).toBe(false);
  }, 120_000);

  it('outside Git, dependency and build directories are skipped by name', () => {
    fill('.venv/lib', LARGE, '.py');
    for (const directory of ['.venv', 'venv', 'target', '__pycache__', '.next', '.tox']) {
      write(`${directory}/notes.txt`, 'tool output\n');
    }
    write('notes.txt', 'mes notes\n');

    const scope = createUserDataScope(root, query);
    expect(scope.paths).toEqual([path.join(root, 'notes.txt')]);
  }, 120_000);

  it('Git ignored data stays protected while ignored code is not examined', () => {
    git(root, 'init', '--quiet');
    write('.gitignore', 'private/\nout/\n*.log\n');
    write('private/clients.csv', 'nom\nA\n');
    write('private/export.js', 'export {};\n');
    write('journal.log', 'ignored, not data\n');
    write('releve.txt', 'ignored by nothing\n');
    fill('out', 2_000, '.js');
    vi.stubEnv('CODEBUDDY_USER_DATA_SCAN_LIMIT', '100');

    const scope = createUserDataScope(root, query);
    expect([...scope.paths].sort()).toEqual([
      path.join(root, 'private', 'clients.csv'),
      path.join(root, 'releve.txt'),
    ]);
  });

  it('keeps Git ignore rules below an untracked parent directory', () => {
    git(root, 'init', '--quiet');
    write('.gitignore', 'public/generated/\n');
    write('public/site.js', 'export {};\n');
    fill('public/generated', 121, '.svg');
    write('public/generated/inventory.csv', 'name\nfixture\n');
    vi.stubEnv('CODEBUDDY_USER_DATA_SCAN_LIMIT', '100');

    const scope = createUserDataScope(root, query);
    expect(scope.paths).toEqual([path.join(root, 'public', 'generated', 'inventory.csv')]);
    expect(writeRefused('public/site.js', scope)).toBe(false);
  });

  it('a project directory ignored by its parent repository keeps its data protected', () => {
    git(root, 'init', '--quiet');
    write('.gitignore', 'work/\n');
    write('work/calc.js', 'export {};\n');
    write('work/clients.csv', 'nom\nA\n');

    const scope = createUserDataScope(path.join(root, 'work'), query);
    expect(scope.paths).toEqual([path.join(root, 'work', 'clients.csv')]);
  });

  it.each([false, true])('the limit still refuses and names its setting (Git: %s)', (inGit) => {
    if (inGit) git(root, 'init', '--quiet');
    fill('src', 50, '.js');
    if (inGit) git(root, 'add', '--all');
    vi.stubEnv('CODEBUDDY_USER_DATA_SCAN_LIMIT', '10');

    expect(() => createUserDataScope(root, query))
      .toThrow(/project scan limit exceeded \(10 entries\).*CODEBUDDY_USER_DATA_SCAN_LIMIT/);
  });

  it('an invalid limit override keeps the bundled limit', () => {
    for (const value of ['', 'abc', '-5', '0', '1e9', '99999999999999999999']) {
      expect(userDataScanLimit({ CODEBUDDY_USER_DATA_SCAN_LIMIT: value } as NodeJS.ProcessEnv), value).toBe(100_000);
    }
    expect(userDataScanLimit({ CODEBUDDY_USER_DATA_SCAN_LIMIT: '250000' } as NodeJS.ProcessEnv)).toBe(250_000);
  });

  it('uses the operator scan limit policy when loading a project environment', () => {
    const name = 'CODEBUDDY_USER_DATA_SCAN_LIMIT';
    try {
      for (const value of [undefined, '250000']) {
        captureOperatorOnlyEnv({ [name]: value } as NodeJS.ProcessEnv);
        vi.stubEnv(name, '1');
        expect(userDataScanLimit()).toBe(value === undefined ? 100_000 : 250_000);
        restoreOperatorOnlyEnv();
        expect(process.env[name]).toBe(value);
        expect(userDataScanLimit()).toBe(value === undefined ? 100_000 : 250_000);
        resetOperatorOnlyEnvSnapshot();
      }
    } finally {
      resetOperatorOnlyEnvSnapshot();
    }
  });
});
