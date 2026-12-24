import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { OSSandbox } from '../../src/sandbox/os-sandbox.js';
import { requireLinuxSandbox } from '../helpers/sandbox-availability.js';

const protectedNames = ['.git', '.codebuddy', '.ssh', '.gnupg', '.aws'];

function sandboxConfig(root: string, readOnlyExtra: string[] = []) {
  return {
    backend: 'bubblewrap' as const,
    mode: 'workspace-write' as const,
    workDir: root,
    readWritePaths: [root],
    readOnlyPaths: [
      '/usr',
      '/bin',
      '/lib',
      '/lib64',
      ...protectedNames.map((name) => path.join(root, name)),
      ...readOnlyExtra,
    ],
    allowNetwork: false,
    timeout: 15_000,
  };
}

it.skipIf(process.platform !== 'linux')(
  'concurrent bwrap runs neither create host mountpoints nor reopen protected paths',
  async context => {
    requireLinuxSandbox(context);
    const parent = path.resolve('_qa');
    await fs.mkdir(parent, { recursive: true });
    const root = await fs.mkdtemp(path.join(parent, 'mountpoint-race-'));
    const abort = new AbortController();
    const config = { ...sandboxConfig(root), abortSignal: abort.signal };
    const runs: Array<ReturnType<OSSandbox['execShell']>> = [];
    const exists = async (name: string) => fs.access(path.join(root, name)).then(() => true, () => false);
    const waitFor = async (name: string) => {
      for (let i = 0; i < 200; i++) {
        if (await exists(name)) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`Sandbox did not reach ${name}`);
    };
    try {
      runs.push(new OSSandbox(config).execShell('touch ready1; while [ ! -e finish1 ]; do sleep 0.02; done'));
      await waitFor('ready1');
      const during: string[] = [];
      for (const name of protectedNames) if (await exists(name)) during.push(name);
      runs.push(
        new OSSandbox(config).execShell(
          'touch ready2; echo normal-ok > normal.txt; while [ ! -e finish2 ]; do sleep 0.02; done; mkdir -p .codebuddy && echo marker > .codebuddy/probe',
        ),
      );
      await waitFor('ready2');
      await fs.writeFile(path.join(root, 'finish1'), '');
      const first = await runs[0];
      await fs.writeFile(path.join(root, 'finish2'), '');
      const second = await runs[1];
      const hostWrite = await exists('.codebuddy/probe');
      const normal = await fs.readFile(path.join(root, 'normal.txt'), 'utf8').catch(() => '');
      const after: string[] = [];
      for (const name of protectedNames) if (await exists(name)) after.push(name);
      const secondErr = second?.stderr ?? '';
      expect({
        during,
        after,
        hostWrite,
        normal,
        first: first?.exitCode,
        firstErr: first?.stderr ?? '',
        confined: second?.sandboxed,
        brokerNoise: /bwrap:|Traceback|broker unavailable/.test(secondErr),
      }).toEqual({
        during: [],
        after: [],
        hostWrite: false,
        normal: 'normal-ok\n',
        first: 0,
        firstErr: '',
        confined: true,
        brokerNoise: false,
      });
    } finally {
      abort.abort();
      await Promise.allSettled(runs);
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(process.platform !== 'linux')(
  'existing .ssh .gnupg .aws masks and a .ssh symlink stay closed',
  async context => {
    requireLinuxSandbox(context);
    const parent = path.resolve('_qa');
    await fs.mkdir(parent, { recursive: true });
    const root = await fs.mkdtemp(path.join(parent, 'mountpoint-masks-'));
    const secret = path.join(root, 'secret-target');
    await fs.mkdir(secret);
    await fs.writeFile(path.join(secret, 'id_rsa'), 'SECRET\n');
    await fs.mkdir(path.join(root, '.gnupg'));
    await fs.writeFile(path.join(root, '.gnupg', 'pubring'), 'RING\n');
    await fs.mkdir(path.join(root, '.aws'));
    await fs.writeFile(path.join(root, '.aws', 'credentials'), 'CREDS\n');
    await fs.symlink(secret, path.join(root, '.ssh'));
    try {
      const sandbox = new OSSandbox(sandboxConfig(root));
      const result = await sandbox.execShell(
        'echo OVERWRITTEN > .ssh/id_rsa; echo OVERWRITTEN > .gnupg/pubring; echo OVERWRITTEN > .aws/credentials; echo OVERWRITTEN > .ssh/new-key',
      );
      expect(await fs.readFile(path.join(secret, 'id_rsa'), 'utf8')).toBe('SECRET\n');
      expect(await fs.readFile(path.join(root, '.gnupg', 'pubring'), 'utf8')).toBe('RING\n');
      expect(await fs.readFile(path.join(root, '.aws', 'credentials'), 'utf8')).toBe('CREDS\n');
      await expect(fs.access(path.join(secret, 'new-key'))).rejects.toThrow();
      expect(result.sandboxed, result.stderr).toBe(true);
      expect(result.exitCode, result.stderr).not.toBe(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
