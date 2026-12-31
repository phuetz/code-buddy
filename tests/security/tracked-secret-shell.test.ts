import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { approveSandboxUnavailableEscalations, clearSandboxEscalationBridge } from '../helpers/sandbox-escalation-bridge.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';

const refusal = /TRACKED_SECRET/;
const qa = path.resolve('_qa');

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=' + path.join(cwd, 'no-hooks'), ...args],
  { cwd, stdio: 'ignore' });
}

describe('tracked credential admission at the shell boundary', () => {
  const bash = new BashTool();
  let root: string;
  let clean: string;

  beforeAll(() => {
    fs.mkdirSync(qa, { recursive: true });
    root = fs.mkdtempSync(path.join(qa, 'tracked-secret-'));
    clean = fs.mkdtempSync(path.join(qa, 'public-repo-'));
    for (const repo of [root, clean]) {
      git(repo, 'init', '-q');
      fs.writeFileSync(path.join(repo, 'public.txt'), 'PUBLIC_FIXTURE\n');
      git(repo, 'add', '--', 'public.txt');
    }
    fs.writeFileSync(path.join(root, '.env'), 'DEMO=FACTICE_SANS_VALEUR\n');
    git(root, 'add', '-f', '--', '.env');
    git(root, 'commit', '-qm', 'Fixture');
    git(root, 'ls-files', '--error-unmatch', '--', '.env');
    fs.writeFileSync(path.join(root, 'public.sh'), 'printf PUBLIC_FIXTURE');
    fs.linkSync(path.join(root, 'public.txt'), path.join(root, 'public-hardlink'));
    if (process.platform !== 'win32') fs.symlinkSync('public.txt', path.join(root, 'public-symlink'));
  });

  afterAll(() => {
    bash.dispose();
    for (const dir of [root, clean]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  // The expected property is refusal before dispatch. Each command is safe on the old version too.
  it.each([
    ['git show', 'git show --stat --oneline HEAD'],
    ['git cat-file', 'git cat-file -t HEAD'],
    ['git log', 'git log -1 --oneline'],
    ['git archive', 'git archive --list'],
    ['git grep', 'git grep PUBLIC_FIXTURE -- public.txt'],
    ['object directory', 'git rev-parse --git-path objects'],
    ['pipe', 'printf public | wc -c'],
    ['subshell', '(printf public)'],
    ['eval', 'eval "printf public"'],
    ['variable', 'label=public && echo "$label"'],
    ['xargs', 'printf public | xargs echo'],
    ['find -exec', 'find public.txt -exec echo public \\;'],
    ['script', 'sh public.sh'],
    ['Python', 'python -c "print(123)"'],
    ['Node', 'node -e "console.log(123)"'],
    ['archive', 'tar -cf public.tar public.txt'],
    ['symlink', 'ls -l public-symlink'],
    ['hardlink', 'ls -l public-hardlink'],
  ])('refuses %s before interpretation', async (_label, command) => {
    const result = await bash.execute(command, 3000, root, undefined, { refuseUnconfinedEscalation: true });
    expect(result.error).toMatch(refusal);
    expect(result.success).toBe(false);
    expect(result.output).toBeUndefined();
  });

  it('refuses the first streaming step without yielding any bytes', async () => {
    const step = await bash.executeStreaming('echo public', 3000, root, undefined, { refuseUnconfinedEscalation: true }).next();
    expect(step).toMatchObject({ done: true, value: { success: false, error: expect.stringMatching(refusal) } });
  });

  it('checks direct argv and permits the same binary in a clean repository', async () => {
    const argv = [process.execPath, '--version'];
    const service = ConfirmationService.getInstance();
    approveSandboxUnavailableEscalations(service);
    try {
      const result = await bash.shellFreeExec(argv, 3000, clean);
      expect(result, result.error).toMatchObject({ success: true, output: process.version });
    } finally { clearSandboxEscalationBridge(service); }
    expect(await bash.shellFreeExec(argv, 3000, root)).toMatchObject({ success: false, error: expect.stringMatching(refusal) });
  });

  it('checks before a bare cd can move the shell away from the protected workspace', async () => {
    expect(await bash.execute('cd ..', 3000, root)).toMatchObject({ success: false, error: expect.stringMatching(refusal) });
  });
});
