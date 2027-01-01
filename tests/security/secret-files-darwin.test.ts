import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSecretFileAccess, classifySecretPath, getHomeCredentialRoots } from '../../src/security/secret-files.js';
import { findCredentialPathInCommand } from '../../src/tools/bash/command-validator.js';
import { restrictionPath } from '../../src/security/path-comparison.js';

const darwin = { platform: 'darwin' as const };
const linux = { platform: 'linux' as const };
const home = '/qa/casse-macos/home';

afterEach(() => vi.unstubAllEnvs());

describe('garde des chemins sur un volume macOS insensible à la casse', () => {
  it('classe les variantes de casse de la racine, des sessions et des chemins privés', () => {
    vi.stubEnv('HOME', home);

    expect(getHomeCredentialRoots(darwin)).toContain(path.posix.join(home, '.codebuddy'));
    expect(classifySecretPath(path.posix.join(home, '.CodeBuddy', 'skill-signing', 'key.pem'), undefined, darwin).secret).toBe(true);
    expect(checkSecretFileAccess(path.posix.join(home, '.CodeBuddy', 'AUTH.ts'), 'read', darwin).secret).toBe(true);
    expect(checkSecretFileAccess(path.posix.join(home, '.CodeBuddy', 'AUTH.ts'), 'write', darwin).secret).toBe(true);
    expect(classifySecretPath(path.posix.join(home, '.CodeBuddy', 'Sessions', 'private.txt'), undefined, darwin).secret).toBe(true);
    expect(classifySecretPath(path.posix.join(home, '.SSH', 'config'), undefined, darwin).secret).toBe(true);
    expect(classifySecretPath('/ETC/SHADOW', undefined, darwin).secret).toBe(true);
    expect(classifySecretPath(path.posix.join(home, '.CodeBuddy', 'settings.json'), undefined, darwin).secret).toBe(false);
  });

  it('refuse les lectures récursives et les chemins dynamiques même sans symlink Linux', () => {
    vi.stubEnv('HOME', home);

    expect(findCredentialPathInCommand('grep -r FAKE ~/.CodeBuddy/skill-signing', 'darwin')).not.toBeNull();
    expect(findCredentialPathInCommand('cat ~/.CodeBuddy/skill-signing/key-$NAME.pem', 'darwin')).not.toBeNull();
    expect(findCredentialPathInCommand('cd ~/.CodeBuddy && cat Sessions/private.txt', 'darwin')).not.toBeNull();
    expect(findCredentialPathInCommand('cat ~/.CodeBuddy/settings.json', 'darwin')).toBeNull();
  });

  it('conserve la distinction de casse sous Linux', () => {
    vi.stubEnv('HOME', home);

    expect(getHomeCredentialRoots(linux)).toContain(path.posix.join(home, '.codebuddy'));
    expect(classifySecretPath(path.posix.join(home, '.CodeBuddy', 'AUTH.ts'), undefined, linux).secret).toBe(false);
    expect(classifySecretPath(path.posix.join(home, '.codebuddy', 'AUTH.ts'), undefined, linux).secret).toBe(true);
  });

  it('respecte les frontières de répertoire sur les trois plateformes', () => {
    expect(restrictionPath('/Users/runner/.CodeBuddy/key.pem', 'darwin').inside('/Users/runner/.codebuddy')).toBe(true);
    expect(restrictionPath('/Users/runner/.CodeBuddy-other/key.pem', 'darwin').inside('/Users/runner/.codebuddy')).toBe(false);
    expect(restrictionPath('/home/runner/.CodeBuddy/key.pem', 'linux').inside('/home/runner/.codebuddy')).toBe(false);
    expect(restrictionPath('C:\\Users\\runner\\.CodeBuddy\\key.pem', 'win32').inside('c:\\users\\runner\\.codebuddy')).toBe(true);
  });

  it('laisse lire un fichier public existant sans extension sous une racine de configuration', () => {
    const nativeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-case-public-'));
    try {
      vi.stubEnv('HOME', nativeHome);
      vi.stubEnv('USERPROFILE', nativeHome);
      const publicFile = path.join(nativeHome, '.config', 'plainfile');
      fs.mkdirSync(path.dirname(publicFile), { recursive: true });
      fs.writeFileSync(publicFile, 'public\n');

      expect(findCredentialPathInCommand(`cat ${publicFile}`)).toBeNull();
      expect(findCredentialPathInCommand(`cat ${path.join(nativeHome, '.config', 'missingdir')}`)).not.toBeNull();
    } finally {
      fs.rmSync(nativeHome, { recursive: true, force: true });
    }
  });
});
