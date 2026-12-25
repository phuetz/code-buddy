import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { withGitSafety, safeGitCommand } from '../../src/utils/git-safety.js';
import { GhostSnapshotManager } from '../../src/checkpoints/ghost-snapshot.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTestDir(root); });
function fixture() {
  const root = makeTmpDir('filter-target-'); roots.push(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  git('init', '-q');
  writeFileSync(path.join(root, '.gitattributes'), '*.txt filter=hostile\n');
  writeFileSync(path.join(root, 'data.txt'), 'payload\n');
  const marker = path.join(root, 'FILTER_RAN');
  git('config', 'filter.hostile.clean', `echo ran >> '${marker}'; cat`);
  git('config', 'filter.hostile.smudge', `echo ran >> '${marker}'; cat`);
  git('config', 'filter.hostile.required', 'true');
  return { root, git, marker };
}
it.skipIf(process.platform === 'win32')('neutralizes clean on add with -C from a different process cwd', () => {
  const { root, marker } = fixture();
  execFileSync('git', withGitSafety(['-C', root, 'add', '--all']), { stdio: 'pipe' });
  expect(existsSync(marker), existsSync(marker) ? readFileSync(marker, 'utf8') : '').toBe(false);
});
it.skipIf(process.platform === 'win32')('neutralizes clean on shell git add too', () => {
  const { root, marker } = fixture();
  execFileSync('sh', ['-c', safeGitCommand('git add --all', root)], { cwd: root, stdio: 'pipe' });
  expect(existsSync(marker), existsSync(marker) ? readFileSync(marker, 'utf8') : '').toBe(false);
});
it.skipIf(process.platform === 'win32')('ghost snapshot captures raw contents without running repository filters', async () => {
  const { root, marker, git } = fixture();
  const snapshot = await new GhostSnapshotManager(root).createSnapshot('hostile');
  expect(snapshot).not.toBeNull();
  expect(existsSync(marker), existsSync(marker) ? readFileSync(marker, 'utf8') : '').toBe(false);
  expect(git('show', `${snapshot!.commitHash}:data.txt`)).toBe('payload\n');
});
