import fs from 'node:fs';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { checkSecretFileAccess, classifySecretPath, getHomeCredentialRoots, scanTrackedNames } from '../../src/security/secret-files.js';
import { findCredentialPathInCommand } from '../../src/tools/bash/command-validator.js';

const shellHome = 'D:\\AgentHome';
const userProfile = 'C:\\Users\\Operator';
const win32 = { platform: 'win32' as const };

afterEach(() => vi.unstubAllEnvs());

describe('classification commune des lecteurs sous Windows', () => {
  it('protège HOME et USERPROFILE même lorsqu’ils désignent deux volumes différents', () => {
    vi.stubEnv('HOME', shellHome);
    vi.stubEnv('USERPROFILE', userProfile);

    expect(getHomeCredentialRoots(win32)).toContain(path.win32.join(shellHome, '.codebuddy'));
    expect(getHomeCredentialRoots(win32)).toContain(path.win32.join(userProfile, '.codebuddy'));
    expect(checkSecretFileAccess(path.win32.join(shellHome, '.codebuddy', 'auth.ts'), 'read', win32).secret).toBe(true);
    expect(checkSecretFileAccess(path.win32.join(userProfile, '.CodeBuddy', 'AUTH.ts'), 'read', win32).secret).toBe(true);
    expect(checkSecretFileAccess(path.win32.join(userProfile, '.CodeBuddy', 'AUTH.ts').replaceAll('\\', '/'), 'read', win32).secret).toBe(true);
  });

  it.each([
    ['bug_finder / LSP', path.win32.join(shellHome, '.codebuddy', 'auth.ts')],
    ['image_edit', path.win32.join(shellHome, '.codebuddy', 'credentials.png')],
    ['understand_video / document', path.win32.join(shellHome, '.codebuddy', 'codex-auth.json')],
    ['paper_qa', path.win32.join(shellHome, '.codebuddy', 'sessions', 'private.pdf')],
    ['OCR / markdown_convert / archive', path.win32.join(shellHome, '.codebuddy', 'skill-signing', 'key.pem')],
    ['configuration SSH', path.win32.join(shellHome, '.ssh', 'config')],
    ['configuration AWS', path.win32.join(shellHome, '.aws', 'credentials')],
    ['configuration Docker', path.win32.join(shellHome, '.docker', 'config.json')],
    ['configuration Google Cloud', path.win32.join(shellHome, '.config', 'gcloud', 'credentials.db')],
    ['fichier .env de projet', path.win32.join('E:\\workspace', '.env')],
  ])('refuse le chemin utilisé par %s', (_reader, file) => {
    vi.stubEnv('HOME', shellHome);
    vi.stubEnv('USERPROFILE', userProfile);
    expect(checkSecretFileAccess(file, 'read', win32).secret).toBe(true);
  });

  it.each([
    ['secrets\\{env,key}', true],
    ['SECRETS/{notes,KEY}', true],
    ['config\\service.{txt,env}', true],
    ['secrets\\{notes,public}', false],
    ['sources\\{env,key}', false],
    ['config\\service.{ts,js}', false],
    ['secrets\\.env.example', false],
  ] as const)('classe le motif Windows %s sans ouvrir de fichier', (pattern, secret) => {
    expect(checkSecretFileAccess(pattern, 'read', win32).secret).toBe(secret);
    expect(findCredentialPathInCommand('Get-Content ' + pattern, 'win32') !== null).toBe(secret);
  });

  it('garde lisibles les fichiers de configuration publics', () => {
    vi.stubEnv('HOME', shellHome);
    vi.stubEnv('USERPROFILE', userProfile);
    expect(classifySecretPath(path.win32.join(shellHome, '.codebuddy', 'settings.json'), undefined, win32).secret).toBe(false);
    expect(classifySecretPath(path.win32.join(shellHome, '.codebuddy', 'provider-health.json'), undefined, win32).secret).toBe(false);
    expect(classifySecretPath(path.win32.join('E:\\workspace', '.env.example'), undefined, win32).secret).toBe(false);
    expect(checkSecretFileAccess(path.win32.join(shellHome, '.codebuddy', 'auth.ts'), 'write', win32).secret).toBe(true);
    expect(checkSecretFileAccess(path.win32.join('E:\\workspace', '.env'), 'write', win32).secret).toBe(false);
  });
});

it.runIf(process.platform === 'win32')('preserves private directory aliases and ordinary names in one Windows inventory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tracked-names-'));
  const home = path.join(root, 'profile');
  const target = path.join(root, 'aliased-directory');
  try {
    fs.mkdirSync(home);
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(home, '.ssh'), 'junction');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const ordinary = ['src/readme.md', 'aliased-directory-other/readme.md'];
    expect(scanTrackedNames(root, isSecret => ordinary.some(isSecret))).toBe(false);
    for (const name of ['aliased-directory/readme.md', 'profile/.ssh/readme.md', 'src/.env']) {
      expect(scanTrackedNames(root, isSecret => [...ordinary, name].some(isSecret))).toBe(true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
