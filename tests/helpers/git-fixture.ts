import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { execFileSync } from 'node:child_process';

/** Isolate disposable remotes while continuing to refuse every network transport. */
export function isolateGitFixtureConfig(): () => void {
  const inheritedConfig = Object.keys(process.env).filter(key =>
    /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(key));
  const policy = { GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' };
  const previous = new Map([...inheritedConfig, ...Object.keys(policy)]
    .map(key => [key, process.env[key]] as const));

  // Install the transport restriction before removing launcher-specific remotes.
  Object.assign(process.env, policy);
  for (const key of inheritedConfig) delete process.env[key];
  return () => {
    // Restore the original remotes before restoring the parent's transport policy.
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** A real repository stops ripgrep from inheriting the caller's ignore rules. */
export function initializeGitFixture(directory: string): void {
  execFileSync('git', ['init', '--quiet'], { cwd: directory, stdio: 'ignore', windowsHide: true });
}

/** Keep a temporary non-repository from discovering the caller's parent repo. */
export async function withoutParentGit<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = realpathSync.native(dirname(directory));
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previous;
  }
}
