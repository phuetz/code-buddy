import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { createSandboxForMode, detectCapabilities } from '../../src/sandbox/os-sandbox.js';

const capabilities = await detectCapabilities();
const linuxSandbox = process.platform === 'linux' && capabilities.bubblewrap;

describe('runtime Node du terminal confiné', () => {
  it.skipIf(!linuxSandbox)('conserve Node et npm sans exposer le reste du HOME ni autoriser une écriture dans le runtime', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-sandbox-'));
    const project = path.join(root, 'project');
    const secret = path.join(root, 'private-canary');
    await fs.mkdir(project);
    execFileSync('git', ['init', '-q', project]);
    await fs.writeFile(secret, 'private-canary');
    const quote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
    const sandbox = await createSandboxForMode('workspace-write', project);
    sandbox.updateConfig({ env: { PATH: process.env.PATH!, HOME: root }, timeout: 20_000 });
    try {
      const node = await sandbox.execShellTracked('node --version && npm --version');
      expect(node.sandboxed).toBe(true);
      expect(node.exitCode, node.stderr).toBe(0);
      expect(node.stdout.split('\n')[0]).toBe(process.version);
      const boundary = await sandbox.execShellTracked(
        `test ! -r ${quote(secret)} && test ! -w ${quote(path.dirname(process.execPath))} && printf safe`,
      );
      expect(boundary.exitCode, boundary.stderr).toBe(0);
      expect(boundary.stdout).toBe('safe');
    } finally {
      await sandbox.cleanup();
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
