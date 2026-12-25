/**
 * Chasse aux bogues du 2026-11-09 — reproduction.
 *
 * Défaut affirmé : `codebaseReplace` en mode regex choisit les fichiers avec
 * ripgrep, qui lit ligne par ligne (`^` = début de ligne,
 * src/tools/codebase-replace-tool.ts:105-110), puis remplace avec
 * `new RegExp(searchPattern, 'g')` sans drapeau `m` (:147) appliqué au fichier
 * entier (:185 et :228) : `^` n'y désigne plus que le début du fichier.
 * L'aperçu dry-run, lui, teste chaque ligne isolément (:201).
 *
 * Ce test affirme le comportement CORRECT : `^const ` remplace chaque ligne
 * qui commence par `const `, comme ripgrep l'a annoncé, et l'aperçu compte ce
 * que l'écriture fera.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { codebaseReplace } from '../../src/tools/codebase-replace-tool.js';
import { getRipgrepPath } from '../../src/utils/ripgrep-path.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe('codebase_replace regex : ancres ^ alignées sur ripgrep', () => {
  let work: string;
  let previousCwd: string;

  beforeEach(() => {
    work = makeTmpDir('cb-chasse-ancres-');
    previousCwd = process.cwd();
    process.chdir(work);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    removeTestDir(work);
  });

  it('(a) remplace les deux lignes `^const ` quand le fichier ne commence pas par elles', async () => {
    const file = path.join(work, 'anch.ts');
    fs.writeFileSync(file, 'import a from "a";\nconst x = 1;\nconst y = 2;\n');

    // Précondition : ripgrep retient bien ce fichier pour ce motif.
    const rgOut = execFileSync(getRipgrepPath(), ['-l', '--', '^const ', 'anch.ts'], { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(rgOut.trim()).toBe('anch.ts');

    const result = await codebaseReplace('^const ', 'let ', { glob: 'anch.ts', isRegex: true });

    expect(result.totalReplacements).toBe(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('import a from "a";\nlet x = 1;\nlet y = 2;\n');
  });

  it('(b) l’aperçu dry-run et l’écriture réelle traitent les mêmes lignes', async () => {
    const file = path.join(work, 'anch2.ts');
    fs.writeFileSync(file, 'const x = 1;\nconst y = 2;\n');

    const dry = await codebaseReplace('^const ', 'let ', { glob: 'anch2.ts', isRegex: true, dryRun: true });
    const previewedLines = (dry.preview ?? '').split('\n').filter((line) => line.startsWith('    + '));
    expect(previewedLines).toEqual(['    + let x = 1;', '    + let y = 2;']);
    expect.soft(dry.totalReplacements).toBe(previewedLines.length);

    const real = await codebaseReplace('^const ', 'let ', { glob: 'anch2.ts', isRegex: true });
    expect.soft(real.totalReplacements).toBe(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('let x = 1;\nlet y = 2;\n');
  });
});
