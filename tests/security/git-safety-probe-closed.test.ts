/**
 * The filter probe of git-safety fails closed on a real Git error.
 *
 * Tests that replace all of `child_process` answer the probe with "no filter"
 * (exit 1, tests/helpers/git-filter-probe.ts), as an unconfigured repository
 * does. Only that exit status means "no filter". Any other Git failure (an
 * unreadable configuration, a missing directory) must refuse the command:
 * running it without the neutralizers would let a repository filter execute.
 * These cases use the real Git binary, without mocks.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { gitNullDevice, safeGitCommand, withGitSafety } from '../../src/utils/git-safety.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) removeTestDir(root);
});

function repository(): string {
  const root = makeTmpDir('git-probe-closed-'); roots.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'pipe' });
  return root;
}

function corruptConfig(root: string): void {
  // Git exits with status 3 ("bad config line"), not 1.
  writeFileSync(path.join(root, '.git', 'config'), '[core\n\trepositoryformatversion = 0\n');
}

describe('git-safety filter probe on real Git errors', () => {
  it('reports no neutralizer for a real repository without filters (exit 1)', () => {
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitNullDevice());
    const root = repository();
    const args = withGitSafety(['status', '--porcelain'], root);
    expect(args.some(arg => arg.startsWith('filter.'))).toBe(false);
    expect(args.slice(-2)).toEqual(['status', '--porcelain']);
  });

  it('neutralizes a real configured filter', () => {
    const root = repository();
    execFileSync('git', ['config', 'filter.hostile.clean', 'cat'], { cwd: root, stdio: 'pipe' });
    expect(withGitSafety(['add', '--all'], root)).toEqual(expect.arrayContaining(['filter.hostile.clean=', 'filter.hostile.required=false']));
  });

  it('refuses an array command when the repository configuration cannot be read', () => {
    const root = repository();
    corruptConfig(root);
    let status: number | null = null;
    try { execFileSync('git', ['config', '--get-regexp', '^filter\\.'], { cwd: root, stdio: 'pipe' }); } catch (error) { status = (error as { status: number | null }).status; }
    expect(status, 'the fixture must produce a real Git error other than "no match"').not.toBe(1);
    expect(status).not.toBeNull();
    expect(() => withGitSafety(['add', '--all'], root)).toThrow('Cannot inspect Git filter configuration safely');
  });

  it('refuses a shell command when the repository configuration cannot be read', () => {
    const root = repository();
    corruptConfig(root);
    expect(() => safeGitCommand('git status', root)).toThrow('Cannot inspect Git filter configuration safely');
  });

  it('refuses when the working directory does not exist', () => {
    const root = repository();
    expect(() => withGitSafety(['status'], path.join(root, 'missing'))).toThrow('Cannot inspect Git filter configuration safely');
  });

  it('does not probe for commands that cannot convert content', () => {
    const root = repository();
    corruptConfig(root);
    expect(withGitSafety(['rev-parse', 'HEAD'], root).slice(-2)).toEqual(['rev-parse', 'HEAD']);
  });
});
