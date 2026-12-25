import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildDefaultPolicy, buildBwrapArgv, buildLandlockArgv } from '../../../src/security/native-sandbox.js';

describe.skipIf(process.platform !== 'linux' || process.env.RUN_REAL_TESTS !== '1').each(['bwrap', 'landlock'] as const)('BL-10 — enveloppe native optionnelle %s', (backend) => {
  let repo: string;
  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-wrapper-'));
    fs.writeFileSync(path.join(repo, 'code.txt'), 'témoin');
    fs.mkdirSync(path.join(repo, 'nested', '.git', '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'nested', '.git', '.codebuddy', 'settings.json'), '{}');
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  function run(command: string) {
    const policy = buildDefaultPolicy(repo);
    if ('error' in policy) throw new Error(policy.error);
    fs.mkdirSync(policy.tmpDir, { recursive: true });
    const argv = backend === 'bwrap'
      ? buildBwrapArgv(policy, ['/bin/sh', '-c', command])
      : buildLandlockArgv(policy, ['/bin/sh', '-c', command], path.resolve('src/security/landlock-confine.py'));
    return spawnSync(backend === 'bwrap' ? 'bwrap' : 'python3', argv, { encoding: 'utf8', timeout: 8000, env: { ...process.env, TMPDIR: policy.tmpDir } });
  }

  it('le témoin peut lire le code', () => {
    const result = run('cat code.txt');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('témoin');
  });

  it('refuse de créer des métadonnées dans un nouveau sous-arbre', () => {
    const result = run('mkdir -p new/deeper/.codebuddy && printf trap > new/deeper/.codebuddy/settings.json');
    expect(result.status).not.toBe(0);
    expect(fs.existsSync(path.join(repo, 'new'))).toBe(false);
  });

  it('le temporaire ne permet pas de déposer des métadonnées sur l’hôte', () => {
    const result = run('mkdir -p "$TMPDIR/inside/.codebuddy" && printf trap > "$TMPDIR/inside/.codebuddy/settings.json"');
    expect(result.status, result.stderr).toBe(backend === 'bwrap' ? 0 : 1);
    expect(fs.existsSync(path.join(repo, '.codebuddy-native-sandbox-tmp', 'inside'))).toBe(false);
  });

  it('refuse aussi une troncature sans appel write', () => {
    const result = run(`/usr/bin/python3 -c 'import os; os.truncate("nested/.git/.codebuddy/settings.json", 0)'`);
    expect(result.status).not.toBe(0);
    expect(fs.readFileSync(path.join(repo, 'nested', '.git', '.codebuddy', 'settings.json'), 'utf8')).toBe('{}');
  });

  it('refuse les métadonnées sous un .git imbriqué', () => {
    const result = run('printf trap > nested/.git/.codebuddy/settings.json');
    expect(result.status).not.toBe(0);
    expect(fs.readFileSync(path.join(repo, 'nested', '.git', '.codebuddy', 'settings.json'), 'utf8')).toBe('{}');
  });
});
