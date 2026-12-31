import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ exists: vi.fn<(path: string) => boolean>() }));
vi.mock('../../src/utils/command-exists.js', () => ({ isExecutableFile: mocks.exists }));
import { resolveBuddyMemoryBin } from '../../src/memory/buddy-memory-client.js';

const platform = process.platform;
const envBin = process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  if (envBin === undefined) delete process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
  else process.env.CODEBUDDY_BUDDY_MEMORY_BIN = envBin;
  mocks.exists.mockReset();
});

describe('buddy-memory resolver', () => {
  it('finds the Windows executable in the target tree', () => {
    delete process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    mocks.exists.mockImplementation((path) => path.endsWith('buddy-memory.exe'));
    expect(resolveBuddyMemoryBin()).toMatch(/buddy-memory\.exe$/);
  });

  // Contre-revue Neon du 19/11 : la base choisissait le nom selon la plateforme.
  // Sous Windows, un binaire Linux voisin ne doit pas passer avant le .exe.
  it('prefers the Windows executable on win32 when both binaries exist', () => {
    delete process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    mocks.exists.mockImplementation((path) => /[\\/]release[\\/]buddy-memory(\.exe)?$/.test(path));
    expect(resolveBuddyMemoryBin()).toMatch(/buddy-memory\.exe$/);
  });

  it('keeps the unsuffixed binary first on Linux when both exist', () => {
    delete process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    mocks.exists.mockImplementation((path) => /[\\/]release[\\/]buddy-memory(\.exe)?$/.test(path));
    expect(resolveBuddyMemoryBin()).toMatch(/[\\/]buddy-memory$/);
  });

  // Revue de la reprise 1 (20/11) : le nom natif gagne sur tous les
  // emplacements, pas seulement dans un même profil.
  it('takes the native Linux binary in debug over a Windows executable in release', () => {
    delete process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    mocks.exists.mockImplementation((path) =>
      /[\\/]release[\\/]buddy-memory\.exe$/.test(path) || /[\\/]debug[\\/]buddy-memory$/.test(path));
    expect(resolveBuddyMemoryBin()).toMatch(/[\\/]debug[\\/]buddy-memory$/);
  });

  it('takes the Windows executable in debug over a Linux binary in release', () => {
    delete process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    mocks.exists.mockImplementation((path) =>
      /[\\/]release[\\/]buddy-memory$/.test(path) || /[\\/]debug[\\/]buddy-memory\.exe$/.test(path));
    expect(resolveBuddyMemoryBin()).toMatch(/[\\/]debug[\\/]buddy-memory\.exe$/);
  });

  // Comme la base : un binaire étranger seul ne s'exécute pas, le résolveur
  // répond absent et laisse resolveBin() tenter le PATH.
  it('ignores a lone Windows executable on Linux', () => {
    delete process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    mocks.exists.mockImplementation((path) => path.endsWith('buddy-memory.exe'));
    expect(resolveBuddyMemoryBin()).toBeNull();
  });

  it('ignores a lone unsuffixed binary on Windows', () => {
    delete process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    mocks.exists.mockImplementation((path) => /[\\/]buddy-memory$/.test(path));
    expect(resolveBuddyMemoryBin()).toBeNull();
  });
});
