import { resolve } from 'node:path';
/**
 * env-files — the boot dotenv cascade: project .env first (dev checkout),
 * then the user-level Cowork and GPU-worker files. Order matters: dotenv
 * never overrides, so first wins.
 */
import { describe, expect, it } from 'vitest';
import { resolveEnvFileCandidates } from './env-files.js';

describe('resolveEnvFileCandidates', () => {
  it('returns project, Cowork, then GPU-worker env files in precedence order', () => {
    const candidates = resolveEnvFileCandidates(resolve('/opt/app/dist-electron/main'), resolve('/home/user'));
    expect(candidates).toEqual([
      resolve('/opt/app/.env'),
      resolve('/home/user/.codebuddy/cowork.env'),
      resolve('/home/user/.codebuddy/gpu-worker-client.env'),
    ]);
  });

  it('resolves the project .env two levels above the main bundle', () => {
    const [project] = resolveEnvFileCandidates(resolve('/home/user/code-buddy/cowork/dist-electron/main'), resolve('/home/user'));
    expect(project).toBe(resolve('/home/user/code-buddy/cowork/.env'));
  });
});
