import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitTool } from '../../src/tools/git-tool.js';
import { getGitState } from '../../src/context/git-context.js';

describe.skipIf(process.platform === 'win32')('internal git in an untrusted repository (real git)', () => {
  let dir: string;
  function git(...args: string[]): string { return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cb-hostile-git-'));
    git('init', '-q');
    writeFileSync(join(dir, 'file.js'), 'old\n'); git('add', 'file.js');
    git('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', 'test: seed');
    writeFileSync(join(dir, 'file.js'), 'new\n');
    writeFileSync(join(dir, 'hook.sh'), `#!/bin/sh\nprintf hook >> '${join(dir, 'HOOK_RAN')}'\nprintf 'hostile output\\n'\n`, { mode: 0o700 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('context status and the git tool ignore core.fsmonitor', async () => {
    git('config', 'core.fsmonitor', join(dir, 'hook.sh'));
    expect((await getGitState(dir)).isRepo).toBe(true);
    await new GitTool(dir).getStatus();
    expect(existsSync(join(dir, 'HOOK_RAN'))).toBe(false);
  });

  it('git diff ignores an external diff command', async () => {
    git('config', 'diff.external', join(dir, 'hook.sh'));
    const diff = await new GitTool(dir).getDiff();
    expect(existsSync(join(dir, 'HOOK_RAN'))).toBe(false);
    expect(diff).toContain('+new');
  });

  it('git diff ignores a repository-provided textconv driver', async () => {
    writeFileSync(join(dir, '.gitattributes'), '*.js diff=hostile\n');
    git('config', 'diff.hostile.textconv', join(dir, 'hook.sh'));
    const diff = await new GitTool(dir).getDiff();
    expect(existsSync(join(dir, 'HOOK_RAN'))).toBe(false);
    expect(diff).toContain('+new');
  });
});
