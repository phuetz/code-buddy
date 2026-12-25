import { randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
let fixture: string;
let offline: string;
const runGit = (...args: string[]) => execFileSync('git', args, { cwd: fixture, stdio: 'pipe' });
const scan = () => spawnSync('bash', ['scripts/ci/gitleaks.sh'], { cwd: fixture, encoding: 'utf8', timeout: 60_000 });
// Un témoin synthétique : ce n'est pas un identifiant utilisable.
const marker = ['ghp', randomBytes(36).toString('hex').slice(0, 36)].join('_');

// The launcher explicitly supports Linux/x86_64 only (verified uname and binary checksum).
// Keep the injected unsupported-platform cases on Linux; do not create fixtures on Windows.
describe.skipIf(process.platform !== 'linux' || process.arch !== 'x64')('gitleaks avant commit', () => {
  beforeAll(() => {
    fixture = mkdtempSync(path.join(tmpdir(), 'gitleaks-worktree-'));
    offline = mkdtempSync(path.join(tmpdir(), 'gitleaks-offline-'));
    mkdirSync(path.join(fixture, 'scripts', 'ci'), { recursive: true });
    copyFileSync(process.env.GITLEAKS_TEST_SCRIPT ?? path.join(root, 'scripts', 'ci', 'gitleaks.sh'), path.join(fixture, 'scripts', 'ci', 'gitleaks.sh'));
    runGit('init', '-q');
    runGit('config', 'user.name', 'Test');
    runGit('config', 'user.email', 'test@example.invalid');
    writeFileSync(path.join(fixture, 'tracked.txt'), 'clean\n');
    runGit('add', 'tracked.txt');
    runGit('commit', '-qm', 'fixture');
  });
  afterAll(() => {
    rmSync(fixture, { recursive: true, force: true });
    rmSync(offline, { recursive: true, force: true });
  });

  it.each([['Darwin', 'arm64'], ['Linux', 'aarch64']])('explique le refus de %s/%s', (system, arch) => {
    const fakeBin = path.join(offline, `uname-${system}-${arch}`);
    mkdirSync(fakeBin);
    writeFileSync(path.join(fakeBin, 'uname'), `#!/bin/sh\nif [ "$1" = -s ]; then echo ${system}; else echo ${arch}; fi\n`, { mode: 0o755 });
    const result = spawnSync('bash', ['scripts/ci/gitleaks.sh'], {
      cwd: fixture, encoding: 'utf8', env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`${system}/${arch}`);
    expect(result.stderr).toContain('Linux/x86_64');
  });

  it('accepte un arbre sans témoin', () => {
    const result = scan();
    expect(result.status, result.stderr).toBe(0);
  }, 120_000);

  it('réutilise hors ligne le binaire vérifié présent sur PATH', () => {
    const cached = path.join(process.env.XDG_CACHE_HOME ?? process.env.TMPDIR ?? tmpdir(), 'gitleaks-8.30.1-linux-x64', 'gitleaks');
    const installed = spawnSync('which', ['gitleaks'], { encoding: 'utf8' }).stdout.trim();
    mkdirSync(path.join(offline, 'bin'));
    copyFileSync(existsSync(cached) ? cached : installed, path.join(offline, 'bin', 'gitleaks'));
    const result = spawnSync('bash', ['scripts/ci/gitleaks.sh'], {
      cwd: fixture, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, PATH: `${path.join(offline, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`, XDG_CACHE_HOME: path.join(offline, 'cache'), HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '' },
    });
    expect(result.status, result.stderr).toBe(0);
  }, 120_000);

  it('refuse un binaire en cache dont la somme est incorrecte', () => {
    const cache = path.join(offline, 'bad-cache', 'gitleaks-8.30.1-linux-x64');
    mkdirSync(cache, { recursive: true });
    writeFileSync(path.join(cache, 'gitleaks'), 'invalid', { mode: 0o755 });
    const fakeBin = path.join(offline, 'fake-bin');
    mkdirSync(fakeBin);
    writeFileSync(path.join(fakeBin, 'gitleaks'), 'invalid', { mode: 0o755 });
    const result = spawnSync('bash', ['scripts/ci/gitleaks.sh'], {
      cwd: fixture, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`, XDG_CACHE_HOME: path.join(offline, 'bad-cache') },
    });
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain('non conforme');
  }, 120_000);

  it('refuse un secret dans un fichier non suivi', () => {
    writeFileSync(path.join(fixture, 'new.txt'), `token=${marker}\n`);
    const result = scan();
    expect(result.status, result.stderr).toBe(1);
    rmSync(path.join(fixture, 'new.txt'));
  }, 120_000);

  it('refuse un secret dans un fichier suivi modifié', () => {
    writeFileSync(path.join(fixture, 'tracked.txt'), `token=${marker}\n`);
    const result = scan();
    expect(result.status, result.stderr).toBe(1);
    writeFileSync(path.join(fixture, 'tracked.txt'), 'clean\n');
  }, 120_000);

  it('refuse un secret indexé même si le fichier de travail est propre', () => {
    writeFileSync(path.join(fixture, 'tracked.txt'), `token=${marker}\n`);
    runGit('add', 'tracked.txt');
    writeFileSync(path.join(fixture, 'tracked.txt'), 'clean\n');
    const result = scan();
    expect(result.status, result.stderr).toBe(1);
  }, 120_000);
});
