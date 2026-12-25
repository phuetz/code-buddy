import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

// Revue Astra du 19/11 : hors dépôt, `git status` sort en 128 et la commande
// annonçait « Working directory is clean », ce qui masquait la cause.
describe('buddy git commit-and-push outside a repository', () => {
  let scratch: string | undefined;
  afterEach(() => removeTmpDir(scratch));

  it('reports the Git error instead of a clean working tree', () => {
    scratch = makeTmpDir('commit-push-outside-');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      GIT_CEILING_DIRECTORIES: path.dirname(scratch),
      // The model is never reached: the command stops at `git status`.
      GROK_API_KEY: 'test-key-not-used',
      GROK_BASE_URL: 'http://127.0.0.1:9/v1',
    };
    delete env.CODEBUDDY_PROVIDER;
    delete env.OLLAMA_HOST;
    delete env.OLLAMA_BASE_URL;
    const result = spawnSync(process.execPath, [tsxCli, path.join(repoRoot, 'src', 'index.ts'), 'git', 'commit-and-push'], {
      cwd: scratch,
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 90_000,
      windowsHide: true,
    });
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.error, output).toBeUndefined();
    expect(result.status, output).toBe(1);
    expect(output).toMatch(/git status: .*not a git repository/i);
    expect(output).not.toContain('Working directory is clean');
  }, 90_000);
});
