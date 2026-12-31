import type { WriteFileOptions } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import fsExtra from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { windowsSymlinkDenied } from '../helpers/config-file-cases.js';

import { registerBundlesCommands } from '../../src/commands/cli/bundles-command.js';
import { PlanTool } from '../../src/tools/plan-tool.js';

let fixtureRoot: string;

async function writePrefixThenFail(
  data: string | Buffer,
  write: (prefix: Buffer) => Promise<void>,
): Promise<never> {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  await write(bytes.subarray(0, 5));
  throw Object.assign(new Error('injected partial write'), { code: 'EIO' });
}

function failDuringWrite(target: string): void {
  // The baseline writes the published paths via fs/promises (bundles) or
  // fs-extra (plan). The atomic writer writes through a temporary FileHandle.
  const directWrite = fs.writeFile;
  vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
    if (file === target && (typeof data === 'string' || Buffer.isBuffer(data))) {
      return writePrefixThenFail(data, prefix => directWrite(file, prefix, options));
    }
    return directWrite(file, data, options);
  });
  const planFs: { writeFile(file: string, data: string | Buffer, options?: WriteFileOptions): Promise<void> } = fsExtra;
  const planWrite = planFs.writeFile;
  vi.spyOn(planFs, 'writeFile').mockImplementation(async (file, data, options) => {
    if (file === target) return writePrefixThenFail(data, prefix => planWrite(file, prefix, options));
    return planWrite(file, data, options);
  });

  const open = fs.open;
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (typeof file === 'string' && file.startsWith(`${target}.tmp.`) && flags === 'w') {
      const handleWrite = handle.writeFile.bind(handle);
      vi.spyOn(handle, 'writeFile').mockImplementation(async (data, options) => {
        if (typeof data === 'string' || Buffer.isBuffer(data)) {
          return writePrefixThenFail(data, prefix => handleWrite(prefix, options));
        }
        return handleWrite(data, options);
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
}

function failDuringRename(target: string): { contents?: string } {
  const temporary: { contents?: string } = {};
  const rename = fs.rename;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === target) {
      temporary.contents = await fs.readFile(from, 'utf8');
      throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
    }
    await rename(from, to);
  });
  return temporary;
}

function program(): Command {
  const command = new Command();
  command.exitOverride();
  command.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerBundlesCommands(command);
  return command;
}

async function removeBundle(): Promise<void> {
  await program().parseAsync(['node', 'buddy', 'bundles', 'remove', 'kept']);
}

beforeEach(async () => {
  fixtureRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-entrypoints-')));
  vi.stubEnv('HOME', fixtureRoot);
  vi.stubEnv('USERPROFILE', fixtureRoot);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  const keepArtifacts = process.env.CODEBUDDY_KEEP_QA_ARTIFACTS === 'true';
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();

  if (!keepArtifacts) {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
});

async function seedBundleStore(): Promise<{ filePath: string; original: string }> {
  const filePath = path.join(fixtureRoot, '.codebuddy', 'bundles.json');
  const original = JSON.stringify({
    version: 1,
    bundles: {
      kept: {
        name: 'kept',
        skills: ['skill-a'],
        createdAt: '2026-12-11T00:00:00.000Z',
        updatedAt: '2026-12-11T00:00:00.000Z',
      },
    },
  }, null, 2);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, original, { mode: 0o600 });
  return { filePath, original };
}

describe('atomic persistence at bundles and plan entry points', () => {
  it('keeps the bundles JSON serialization and private mode on success', async () => {
    const { filePath } = await seedBundleStore();

    await removeBundle();

    expect(await fs.readFile(filePath, 'utf8')).toBe(JSON.stringify({ version: 1, bundles: {} }, null, 2));
    if (process.platform !== 'win32') {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    }
  });

  it('preserves the mode of an existing bundles.json', async () => {
    const { filePath } = await seedBundleStore();
    await fs.chmod(filePath, 0o640);

    await removeBundle();

    if (process.platform !== 'win32') {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o640);
    }
  });

  it.skipIf(windowsSymlinkDenied)('updates the valid bundles.json symlink target without replacing the link', async () => {
    const { filePath } = await seedBundleStore();
    const targetPath = path.join(fixtureRoot, 'real-bundles.json');
    await fs.rename(filePath, targetPath);
    await fs.symlink(targetPath, filePath, 'file');
    const canonicalTarget = await fs.realpath(filePath);

    await removeBundle();

    expect((await fs.lstat(filePath)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(filePath)).toBe(canonicalTarget);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(JSON.stringify({ version: 1, bundles: {} }, null, 2));
  });

  it.each(['partial', 'rename'] as const)(
    'preserves bundles.json byte-for-byte when the %s phase fails',
    async kind => {
      const { filePath, original } = await seedBundleStore();
      const temporary = kind === 'rename' ? failDuringRename(filePath) : undefined;
      if (kind === 'partial') failDuringWrite(filePath);

      await expect(removeBundle()).rejects.toMatchObject({ code: 'EIO' });
      expect(await fs.readFile(filePath, 'utf8')).toBe(original);
      if (kind === 'rename') {
        expect(temporary?.contents).toBe(JSON.stringify({ version: 1, bundles: {} }, null, 2));
      }
    },
  );

  it('publishes a complete bundles document under concurrent removals', async () => {
    const { filePath } = await seedBundleStore();

    await Promise.all([removeBundle(), removeBundle()]);

    expect(await fs.readFile(filePath, 'utf8')).toBe(JSON.stringify({ version: 1, bundles: {} }, null, 2));
  });

  it('keeps PLAN.md update serialization and its existing mode on success', async () => {
    const planPath = path.join(fixtureRoot, 'PLAN.md');
    const original = '# Execution Plan\n\n## Steps\n- [ ] Existing step\n';
    await fs.writeFile(planPath, original, { mode: 0o640 });

    const result = await new PlanTool(fixtureRoot).execute({
      action: 'update',
      step: 'Existing step',
      status: 'completed',
    });

    expect(result.success).toBe(true);
    expect(await fs.readFile(planPath, 'utf8')).toBe(original.replace('- [ ]', '- [x]'));
    if (process.platform !== 'win32') {
      expect((await fs.stat(planPath)).mode & 0o777).toBe(0o640);
    }
  });

  it.skipIf(windowsSymlinkDenied)('updates the valid PLAN.md symlink target without replacing the link', async () => {
    const planPath = path.join(fixtureRoot, 'PLAN.md');
    const targetPath = path.join(fixtureRoot, 'real-PLAN.md');
    const original = '# Execution Plan\n\n## Steps\n- [ ] Existing step\n';
    await fs.writeFile(targetPath, original, { mode: 0o640 });
    await fs.symlink(targetPath, planPath, 'file');
    const canonicalTarget = await fs.realpath(planPath);

    const result = await new PlanTool(fixtureRoot).execute({
      action: 'update',
      step: 'Existing step',
      status: 'completed',
    });

    expect(result.success).toBe(true);
    expect((await fs.lstat(planPath)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(planPath)).toBe(canonicalTarget);
    expect(await fs.readFile(targetPath, 'utf8')).toBe(original.replace('- [ ]', '- [x]'));
  });

  it.each(['partial', 'rename'] as const)(
    'preserves PLAN.md byte-for-byte when update reaches a %s failure',
    async kind => {
      const planPath = path.join(fixtureRoot, 'PLAN.md');
      const original = '# Execution Plan\n\n## Steps\n- [ ] Existing step\n';
      await fs.writeFile(planPath, original, { mode: 0o640 });
      const temporary = kind === 'rename' ? failDuringRename(planPath) : undefined;
      if (kind === 'partial') failDuringWrite(planPath);

      await expect(
        new PlanTool(fixtureRoot).execute({
          action: 'update',
          step: 'Existing step',
          status: 'completed',
        }),
      ).rejects.toMatchObject({ code: 'EIO' });
      expect(await fs.readFile(planPath, 'utf8')).toBe(original);
      if (kind === 'rename') {
        expect(temporary?.contents).toBe(original.replace('- [ ]', '- [x]'));
      }
    },
  );

  it('publishes one complete PLAN.md update under concurrent rewrites', async () => {
    const planPath = path.join(fixtureRoot, 'PLAN.md');
    const original = '# Execution Plan\n\n## Steps\n- [ ] Existing step\n';
    await fs.writeFile(planPath, original, { mode: 0o640 });

    await Promise.all([
      new PlanTool(fixtureRoot).execute({
        action: 'update',
        step: 'Existing step',
        status: 'completed',
      }),
      new PlanTool(fixtureRoot).execute({
        action: 'update',
        step: 'Existing step',
        status: 'in_progress',
      }),
    ]);

    expect([
      original.replace('- [ ]', '- [x]'),
      original.replace('- [ ]', '- [/]'),
    ]).toContain(await fs.readFile(planPath, 'utf8'));
  });
});
