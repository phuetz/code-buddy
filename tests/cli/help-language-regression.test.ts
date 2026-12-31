import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tsx = createRequire(import.meta.url).resolve('tsx/cli');
const commands = ['import', 'explain', 'self', 'curator', 'share', 'cost'];
const moreCommands = [['config'], ['policy'], ['policy', 'check'], ['policy', 'repair'], ['film'], ['film', 'from-prompt'], ['assistant', 'benchmark'], ['assistant', 'compare']];

describe('language of public CLI help', () => {
  it.each(commands)('describes %s options in English', (command) => {
    const result = spawnSync(process.execPath, [tsx, path.join(root, 'src/index.ts'), command, '--help'], {
      cwd: root, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, NO_COLOR: '1' },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toMatch(/[àâçéèêëîïôùûüœ]/i);
    expect(result.stdout).not.toMatch(/\b(?:afficher|dossier|fichier|rapport|depuis|sans|avec|pour|dans|sortie|lister|importer|exporter|comprendre|lire|chemin|sujet)\b/i);
  }, 30_000);

  it.each(moreCommands)('uses English descriptions in %s', (...parts) => {
    const result = spawnSync(process.execPath, [tsx, path.join(root, 'src/index.ts'), ...parts, '--help'], {
      cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, NO_COLOR: '1' },
    });
    expect(result.status, result.stderr).toBe(0);
    // Preserve the actual default narration language in the film command.
    const help = result.stdout.replace('(default: "français")', '');
    expect(help).not.toMatch(/[àâçéèêëîïôùûüœ]/i);
    expect(help).not.toMatch(/\b(?:rapport|depuis|sans|avec|pour|dans|sortie|liste|montrer|musique|langue|nombre|format court|generer|chemin)\b/i);
  }, 30_000);
});
