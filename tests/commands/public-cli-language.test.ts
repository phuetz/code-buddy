import { describe, expect, it } from 'vitest';
import { createLoopCommand } from '../../src/commands/loop-cli.js';
import { collectChangelogCommits, createChangelogCommand } from '../../src/commands/changelog.js';

describe('public CLI language', () => {
  it('describes the development loop and its options in English', () => {
    const help = createLoopCommand().helpInformation();
    expect(help).toContain('Autonomous development loop');
    expect(help).toContain('Maximum turns');
    expect(help).toContain('permission mode');
  });

  it('describes changelog options and repository errors in English', async () => {
    expect(createChangelogCommand().helpInformation()).toContain('Generate release notes');
    await expect(collectChangelogCommits({}, {
      cwd: '/nonexistent-project',
      runGit: async () => { throw new Error('git failed'); },
    })).rejects.toThrow('This directory is not a Git repository');
  });
});
