import { existsSync, readFileSync, realpathSync, statSync } from 'fs';
import { isAbsolute, relative, resolve, sep } from 'path';

export function getElectronBaseDirs(projectRoot: string): string[] {
  return [
    resolve(projectRoot, 'cowork'),
    projectRoot,
  ];
}

export function getElectronBinaryCandidates(baseDir: string): string[] {
  const binName = process.platform === 'win32' ? 'electron.cmd' : 'electron';
  const electronPkgPath = resolve(baseDir, 'node_modules', 'electron', 'dist', 'electron');
  const electronExe = process.platform === 'win32' ? electronPkgPath + '.exe' : electronPkgPath;
  return [
    resolve(baseDir, 'node_modules', '.bin', binName),
    electronExe,
  ];
}

export function hasElectronBinary(baseDir: string): boolean {
  return getElectronBinaryCandidates(baseDir).some((candidate) => existsSync(candidate));
}

/**
 * The Electron executable that the `electron` package downloads into `dist/`,
 * as named by its `path.txt`. A `.bin/electron` shim alone does not count: it
 * exists even when the binary download failed.
 */
export function electronExecutablePath(baseDir: string): string | null {
  const packageDir = resolve(baseDir, 'node_modules', 'electron');
  const pathFile = resolve(packageDir, 'path.txt');
  const platformDefault = process.platform === 'win32' ? 'electron.exe' : 'electron';
  try {
    const executableName = existsSync(pathFile) ? readFileSync(pathFile, 'utf8').trim() || platformDefault : platformDefault;
    if (isAbsolute(executableName)) return null;
    const dist = resolve(realpathSync(packageDir), 'dist');
    const executable = resolve(dist, executableName);
    if (!isStrictlyInside(dist, executable)) return null;
    const canonical = realpathSync(executable);
    return isStrictlyInside(dist, canonical) && statSync(canonical).isFile() ? executable : null;
  } catch {
    return null;
  }
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return suffix !== '' && suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

export function resolveElectronBinaryPath(projectRoot: string): string {
  for (const baseDir of getElectronBaseDirs(projectRoot)) {
    const candidate = getElectronBinaryCandidates(baseDir).find((pathValue) => existsSync(pathValue));
    if (candidate) {
      return candidate;
    }
  }

  throw new Error('Electron binary not found. Run: buddy install-gui');
}
