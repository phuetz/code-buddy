import { GIT_SAFETY_ARGS } from '../../src/utils/git-safety.js';
import { execFileSync } from 'child_process';
import * as path from 'path';

jest.mock('child_process', () => ({
  execFileSync: jest.fn((command: string, args: string[]) => {
    if (command === 'git') {
      expect(args.slice(0, GIT_SAFETY_ARGS.length)).toEqual([...GIT_SAFETY_ARGS]);
      args = args.slice(GIT_SAFETY_ARGS.length);
    }
    // Fusion contestés-suite : withGitSafety découvre les pilotes de filtre
    // (git config --get-regexp ^filter.) ; le statut 1 signifie « aucun pilote ».
    if (command === 'git' && args[0] === 'config' && args.includes('--get-regexp')) {
      throw Object.assign(new Error('no filter driver'), { status: 1 });
    }
    if (command === 'git' && args[0] === 'rev-parse') {
      throw new Error('fatal: Needed a single revision');
    }
    return Buffer.from('');
  }),
}));

jest.mock('fs', () => ({
  existsSync: jest.fn(() => false),
}));

import { handleWorktree } from '../../src/commands/handlers/worktree-handlers.js';

describe('Worktree shell safety', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('passes branch names as arguments instead of shell text', () => {
    const result = handleWorktree(['add', '/tmp/worktree-safe', 'feature; rm -rf /']);

    expect(result.handled).toBe(true);
    // The handler resolves the path (drive letter + backslashes on Windows).
    expect(execFileSync).toHaveBeenCalledWith(
      'git',
      [...GIT_SAFETY_ARGS, 'worktree', 'add', '-b', 'feature; rm -rf /', path.resolve('/tmp/worktree-safe')],
      expect.objectContaining({ stdio: 'pipe' })
    );
  });
});
