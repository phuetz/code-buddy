/** Linux private output storage. Existing permissions are checked, never repaired. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { boundaryDiagnostic } from './secret-boundary.js';

/** Safe, actionable activation failure; never retains the original error/cause. */
export class PrivateOutputError extends Error {
  constructor(location: string, remedy: string) {
    super(boundaryDiagnostic(`Secret boundary private storage refused output: ${location}. ${remedy}`));
    this.name = 'PrivateOutputError';
  }
}

function permissionRemedy(location: string, mode: '700' | '600'): string {
  const quoted = "'" + location.replace(/'/g, "'\\''") + "'";
  return `Vérifier le chemin puis exécuter chmod ${mode} -- ${quoted} ; réessayer. Aucun droit existant n'a été modifié.`;
}

function failure(error: unknown, location: string): PrivateOutputError {
  return error instanceof PrivateOutputError ? error
    : new PrivateOutputError(location, 'Vérifier les droits, le propriétaire et l’espace disque ; choisir un chemin privé sans lien symbolique.');
}

function assertOwner(stats: fs.Stats, location: string): void {
  if (stats.uid !== process.getuid?.()) throw new PrivateOutputError(location, 'Choisir un chemin privé appartenant à cet utilisateur.');
}

function assertFile(stats: fs.Stats, location: string): void {
  assertOwner(stats, location);
  if (!stats.isFile() || stats.nlink !== 1) throw new PrivateOutputError(location, 'Choisir un fichier privé ordinaire sans lien symbolique ni lien physique partagé.');
  if ((stats.mode & 0o077) !== 0) throw new PrivateOutputError(location, permissionRemedy(location, '600'));
}

/** Validate all components and pin the private directory before opening any file. */
function openDirectory(dir: string): number {
  if (process.platform !== 'linux') throw new PrivateOutputError(dir, 'Le stockage privé requiert Linux ; cette plateforme n’est pas prise en charge.');
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  let location = path.parse(dir).root;
  let fd = fs.openSync(location, flags);
  try {
    // Walk relative to pinned directory descriptors, never re-resolve an ancestor.
    for (const part of dir.slice(path.parse(dir).root.length).split(path.sep).filter(Boolean)) {
      location = path.join(location, part);
      const pinned = `/proc/self/fd/${fd}/${part}`;
      const existing = fs.lstatSync(pinned, { throwIfNoEntry: false });
      if (!existing) {
        const parent = fs.fstatSync(fd);
        const parentPath = path.dirname(location);
        assertOwner(parent, parentPath);
        if ((parent.mode & 0o022) !== 0) throw new PrivateOutputError(parentPath, permissionRemedy(parentPath, '700'));
        try { fs.mkdirSync(pinned, { mode: 0o700 }); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      const next = fs.openSync(pinned, flags);
      fs.closeSync(fd);
      fd = next;
    }
    const stats = fs.fstatSync(fd);
    assertOwner(stats, dir);
    if ((stats.mode & 0o077) !== 0) throw new PrivateOutputError(dir, permissionRemedy(dir, '700'));
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw failure(error, location);
  }
}

export function ensurePrivateOutputDirectory(dir: string): void {
  try { fs.closeSync(openDirectory(path.resolve(dir))); }
  catch (error) { throw failure(error, path.resolve(dir)); }
}

function openAppend(pinned: string, location: string): number {
  let fd: number;
  try {
    fd = fs.openSync(pinned, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    fd = fs.openSync(pinned, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
  }
  try { assertFile(fs.fstatSync(fd), location); return fd; }
  catch (error) { fs.closeSync(fd); throw error; }
}

/** RunStore owns/ends the returned stream. The file is pinned by its descriptor. */
export function createPrivateOutputStream(file: string): fs.WriteStream {
  let dirFd: number | undefined;
  let fd: number | undefined;
  try {
    dirFd = openDirectory(path.dirname(path.resolve(file)));
    const pinned = `/proc/self/fd/${dirFd}/${path.basename(file)}`;
    fd = openAppend(pinned, path.resolve(file));
    const stream = fs.createWriteStream('', { fd, autoClose: true, encoding: 'utf8' });
    fd = undefined; // stream now owns the descriptor
    return stream;
  } catch (error) {
    throw failure(error, path.resolve(file));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (dirFd !== undefined) fs.closeSync(dirFd);
  }
}

/** Exclusive staging and fsync before rename; append never truncates an original. */
export function writePrivateOutput(file: string, data: string | Buffer, append = false): void {
  let dirFd: number | undefined;
  let fd: number | undefined;
  let temporary: string | undefined;
  try {
    const absolute = path.resolve(file);
    dirFd = openDirectory(path.dirname(absolute));
    const pinned = `/proc/self/fd/${dirFd}/${path.basename(absolute)}`;
    const existing = fs.lstatSync(pinned, { throwIfNoEntry: false });
    if (existing) assertFile(existing, absolute);
    if (append) {
      fd = openAppend(pinned, path.resolve(file));
      fs.writeFileSync(fd, data, 'utf8');
      fs.fsyncSync(fd);
    } else {
      const candidate = `${pinned}.tmp-${randomUUID()}`;
      fd = fs.openSync(candidate, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      temporary = candidate; // only clean up after our exclusive creation succeeded
      fs.writeFileSync(fd, data, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      const current = fs.lstatSync(pinned, { throwIfNoEntry: false });
      if (current) assertFile(current, absolute);
      fs.renameSync(temporary, pinned);
      temporary = undefined;
      fs.fsyncSync(dirFd);
    }
  } catch (error) {
    throw failure(error, path.resolve(file));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (temporary) { try { fs.unlinkSync(temporary); } catch { /* only our exclusive temporary */ } }
    if (dirFd !== undefined) fs.closeSync(dirFd);
  }
}
