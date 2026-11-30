import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

describe('buddy login (real CLI) without a browser', () => {
  it('announces nothing about opening a browser before refusing', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'cb-login-announce-'));
    try {
      const result = spawnSync(process.execPath, [tsxCli, 'src/index.ts', 'login'], {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: path.join(home, '.config'),
          XDG_DATA_HOME: path.join(home, '.local', 'share'),
          CODEBUDDY_LOGIN_NO_BROWSER: 'true',
          NODE_ENV: 'development',
          VITEST: '',
          FORCE_COLOR: '0',
          NO_COLOR: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 90_000,
        windowsHide: true,
      });
      expect(result.error, result.stderr).toBeUndefined();
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).toBe(1);
      expect(output).toContain('needs an interactive terminal and a browser');
      expect(output).not.toMatch(/Opening your browser/i);
      expect(output).not.toMatch(/Sign in with your ChatGPT account/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);
});
