import { GIT_SAFETY_ARGS } from '../../src/utils/git-safety.js';
import { execFileSync } from 'child_process';

jest.mock('child_process', () => ({
  execFileSync: jest.fn(),
}));

import { handleDiff } from '../../src/commands/handlers/extra-handlers.js';

describe('handleDiff shell safety', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('uses structured git argv for diff collection', async () => {
    (execFileSync as unknown as jest.Mock).mockImplementation((command: string, args: string[]) => {
      if (command === 'git' && args.includes('rev-parse')) return 'true';
      if (command === 'git' && args.includes('diff') && args.includes('--cached')) return 'cached diff';
      if (command === 'git' && args.includes('diff')) return 'unstaged diff';
      return '';
    });

    const result = await handleDiff([]);

    expect(execFileSync).toHaveBeenCalledWith('git', [...GIT_SAFETY_ARGS, 'rev-parse', '--is-inside-work-tree'], expect.any(Object));
    expect(execFileSync).toHaveBeenCalledWith('git', [...GIT_SAFETY_ARGS, 'diff', '--no-ext-diff', '--no-textconv'], expect.any(Object));
    expect(execFileSync).toHaveBeenCalledWith('git', [...GIT_SAFETY_ARGS, 'diff', '--no-ext-diff', '--no-textconv', '--cached'], expect.any(Object));
    expect(result.handled).toBe(true);
    expect(result.entry?.content).toContain('unstaged diff');
  });
});
