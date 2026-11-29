/**
 * Real projects larger than the former fixed 20 000-entry scan: a Python
 * project whose `.venv/` is ignored by Git, a front-end project with tracked
 * assets, and the same layouts outside Git. Data files stay protected.
 */
import { execFileSync } from 'node:child_process';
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
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-data-scope-large-')));
  root = path.join(base, 'project');
  fs.mkdirSync(root);
  // A non-repository fixture must not discover a repository above the temporary directory.
  vi.stubEnv('GIT_CEILING_DIRECTORIES', base);
  vi.stubEnv('CODEBUDDY_USER_DATA_SCAN_LIMIT', '');
  write('calc.js', 'export function add(a, b) { return a - b; }\n');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('user-data scope on large real projects', () => {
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
