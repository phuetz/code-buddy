import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SELF_EVOLUTION_TOOL } from '../../src/codebuddy/tool-definitions/self-evolution-tools.js';
import { PRODUCT_CHANGELOG_PATH } from '../../src/self-model/evolution-notes.js';
import { SelfEvolutionTool } from '../../src/tools/registry/self-evolution-tools.js';
import { repoScratchRoot } from '../helpers/tmp.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('self_evolution', () => {
  it('is exposed, dispatched, read-only, and never fleet-safe', () => {
    const tool = new SelfEvolutionTool();
    expect(SELF_EVOLUTION_TOOL.function.name).toBe('self_evolution');
    expect(tool.getSchema().name).toBe('self_evolution');
    expect(tool.getMetadata()).toMatchObject({
      name: 'self_evolution',
      modifiesFiles: false,
      makesNetworkRequests: false,
      requiresConfirmation: false,
    });
    expect(tool.getMetadata().fleetSafe).toBeUndefined();
    expect(tool.validate({ since: '2026-09-03', limit: 3 }).valid).toBe(true);
    expect(tool.validate({ since: 'tomorrow' }).valid).toBe(false);
  });

  it('answers from the packaged notes when the active project has its own changelog', async () => {
    const root = await fs.mkdtemp(path.join(repoScratchRoot(process.cwd()), '.evo1-test-'));
    roots.push(root);
    await fs.writeFile(
      path.join(root, 'CHANGELOG.md'),
      '## [Unreleased]\n\n### Journal tiers — 2098-01-01\n\n- SENTINELLE-PROJET-TIERS.\n',
      'utf8',
    );

    const result = await new SelfEvolutionTool().execute(
      { limit: 2 },
      { cwd: root },
    );
    expect(result.success).toBe(true);
    expect(result.output).toContain(`Source: ${path.resolve('CHANGELOG.md')}`);
    expect(result.output).not.toContain('SENTINELLE-PROJET-TIERS');
    expect(result.output).not.toContain('Journal tiers');
    expect((result.data as { notes: unknown[] }).notes).toHaveLength(2);
    await expect(fs.stat(path.join(root, '.codebuddy'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('applies since and subject together to the packaged changelog', async () => {
    const readFile = vi.spyOn(fs, 'readFile').mockResolvedValueOnce([
      '## [Unreleased]',
      '### Voix ancienne — 2026-09-02',
      '- Le micro fonctionne.',
      '### Voix plus fiable — 2026-09-03',
      '- La voix distingue mieux les échanges.',
      '### Écran plus lisible — 2026-09-04',
      '- Les boutons ont davantage de contraste.',
    ].join('\n'));
    try {
      const result = await new SelfEvolutionTool().execute({ since: '2026-09-03', subject: 'voix', limit: 3 });
      expect(readFile).toHaveBeenCalledWith(PRODUCT_CHANGELOG_PATH, 'utf8');
      expect(result.success).toBe(true);
      expect(result.output).toContain('Voix plus fiable');
      expect(result.output).not.toContain('Voix ancienne');
      expect(result.output).not.toContain('Écran plus lisible');
      expect(result.data).toMatchObject({ notes: [{ title: 'Voix plus fiable — 2026-09-03', date: '2026-09-03' }] });
    } finally {
      readFile.mockRestore();
    }
  });
});
