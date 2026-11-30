import { mkdtemp, mkdir, writeFile, rm, readFile } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { Command } from 'commander';
import { tmpdir } from 'os';
import { spawn } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('child_process', () => ({
  spawn: vi.fn(),
}));

import { createInfluencerCommand } from '../../src/commands/influencer.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('influencer command', () => {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

  let fixture: string;
  beforeEach(async () => {
    logSpy.mockClear();
    fixture = await mkdtemp(join(tmpdir(), 'influencer-fixture-'));
    // Synthetic scripts: listing requires no private media pipeline or provider.
    const scripts = {
      'broll-batch.py': 'Banque B-roll de test',
      'make-influencer-batch.py': 'Présentation de sujets de test',
      'lisa-clip-batch.py': 'Banque de clips de test',
    };
    for (const [name, description] of Object.entries(scripts)) {
      await writeFile(join(fixture, name), `#!/usr/bin/env python3\n"""${description}"""\n`);
    }
    await writeFile(join(fixture, 'README.md'), 'Fixture');
    await mkdir(join(fixture, 'ignored.py'));
  });
  afterEach(async () => { await rm(fixture, { recursive: true, force: true }); });

  it('lists Python scripts with their first docstring line', async () => {
    const program = new Command().exitOverride();
    program.addCommand(createInfluencerCommand(fixture));

    await program.parseAsync(['node', 'buddy', 'influencer', 'list']);

    const output = logSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(output).toContain(
      'broll-batch.py — Banque B-roll de test'
    );
    expect(output).toContain("make-influencer-batch.py — Présentation de sujets de test");
    expect(output).toContain('lisa-clip-batch.py — Banque de clips de test');
    expect(output.split('\n')).toHaveLength(3);
    expect(output).not.toContain('ignored.py');
    expect(output).not.toContain('README');
  });

  it.each(['list', 'short', 'broll', 'clips', 'readme'])('reports missing optional assets for %s without spawning', async (action) => {
    const command = createInfluencerCommand(join(fixture, 'absent')).exitOverride();
    command.configureOutput({ writeErr: () => undefined });
    await expect(command.parseAsync([action, ...(action === 'short' ? ['subject'] : [])], { from: 'user' }))
      .rejects.toMatchObject({ code: 'influencer.assetMissing', exitCode: 1 });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('is registered lazily in the CLI entry point', async () => {
    const indexSource = await readFile(resolve(REPO_ROOT, 'src/index.ts'), 'utf8');

    expect(indexSource).toMatch(
      /addLazyCommand\(\s*program,\s*'influencer',\s*'Influencer & book-trailer media pipeline \(scripts\/influencer\)'/
    );
    expect(indexSource).toContain("import('./commands/influencer.js')");
  });
});
