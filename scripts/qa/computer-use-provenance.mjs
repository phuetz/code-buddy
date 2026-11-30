import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function pilotProvenance(root) {
  root = resolve(root);
  const digest = createHash('sha256');
  let files = 0;
  function visit(relative) {
    const path = join(root, relative);
    if (!existsSync(path)) return;
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(`${relative}/${name}`);
      return;
    }
    const bytes = stat.isSymbolicLink() ? Buffer.from(readlinkSync(path)) : readFileSync(path);
    digest.update(`${relative}\0${stat.isSymbolicLink() ? 'link' : 'file'}\0${bytes.length}\0`);
    digest.update(bytes);
    files++;
  }
  for (const path of ['src', 'scripts', 'package.json', 'tsconfig.json']) visit(path);
  // git rev-parse in an archive beneath a worktree would report its parent's
  // HEAD. An archive without its own .git must never inherit that identity.
  const revision = existsSync(join(root, '.git'))
    ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
    : null;
  return { root, revision, sourceSha256: digest.digest('hex'), sourceFiles: files,
    revisionSource: revision ? 'own-git-metadata' : 'archive-without-git-metadata' };
}
