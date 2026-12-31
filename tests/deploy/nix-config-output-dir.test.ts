import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeNixConfigs } from '../../src/deploy/nix-config.js';

describe('writeNixConfigs', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'nix-output-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('creates a missing output directory, as `buddy deploy nix --output` promises', async () => {
    const outputDir = path.join(root, 'absent', 'nix');

    const written = await writeNixConfigs(outputDir, {
      packageName: 'codebuddy',
      version: '1.0.0',
      description: 'test',
      nodeVersion: '22',
    });

    await expect(fs.readFile(written.flake, 'utf8')).resolves.toContain('codebuddy');
    await expect(fs.readFile(written.defaultNix, 'utf8')).resolves.toContain('1.0.0');
  });
});
