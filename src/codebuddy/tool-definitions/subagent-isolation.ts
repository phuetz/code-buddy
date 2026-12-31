export const worktreeIsolationProperty = {
  type: 'string' as const,
  enum: ['worktree'],
  description: 'Check out a Git worktree for the subagent and run its file tools there.',
};
