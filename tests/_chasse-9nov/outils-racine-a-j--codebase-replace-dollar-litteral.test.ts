/**
 * Chasse aux bogues du 2026-11-09 — reproduction.
 *
 * Défaut affirmé : en mode littéral (`isRegex: false`), `codebaseReplace`
 * échappe le motif (src/tools/codebase-replace-tool.ts:153) mais passe la
 * chaîne de remplacement telle quelle à `String.prototype.replace` (:228 pour
 * l'écriture, :204 pour l'aperçu). Les motifs spéciaux `$$`, `$&`, `$'` et
 * `$`` y sont donc interprétés, alors que la documentation de l'outil réserve
 * les `$1`, `$2` au mode regex
 * (src/codebuddy/tool-definitions/codebase-replace-tools.ts:23).
 *
 * Ce test affirme le comportement CORRECT : en mode littéral, le texte de
 * remplacement est écrit tel quel, octet pour octet.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { codebaseReplace } from '../../src/tools/codebase-replace-tool.js';

let work: string;
let previousCwd: string;

beforeEach(() => {
  work = makeTmpDir('cb-chasse-replace-dollar-');
  previousCwd = process.cwd();
  process.chdir(work);
});

afterEach(() => {
  process.chdir(previousCwd);
  removeTestDir(work);
});

describe('codebase_replace — mode littéral et caractère $', () => {
  it('écrit `$$` tel quel (gabarit JS `$${x}`)', async () => {
    const file = path.join(work, 'lit.ts');
    fs.writeFileSync(file, 'const s = fmt(x);\n');

    const result = await codebaseReplace('fmt(x)', '`$${x}`', { glob: 'lit.ts' });

    expect(result.filesChanged).toBe(1);
    expect(fs.readFileSync(file, 'utf-8')).toBe('const s = `$${x}`;\n');
  });

  it("écrit `$'` tel quel (chaîne ANSI-C bash) sans insérer la suite du fichier", async () => {
    const file = path.join(work, 'run.sh');
    fs.writeFileSync(file, 'echo X\nexit 0\n');

    const result = await codebaseReplace('echo X', "echo $'\\n'", { glob: 'run.sh' });

    expect(result.filesChanged).toBe(1);
    expect(fs.readFileSync(file, 'utf-8')).toBe("echo $'\\n'\nexit 0\n");
  });

  it("l'aperçu dry-run montre lui aussi le remplacement littéral", async () => {
    const file = path.join(work, 'lit.ts');
    fs.writeFileSync(file, 'const s = fmt(x);\n');

    const result = await codebaseReplace('fmt(x)', '`$${x}`', { glob: 'lit.ts', dryRun: true });

    expect(fs.readFileSync(file, 'utf-8')).toBe('const s = fmt(x);\n');
    expect(result.preview).toContain('+ const s = `$${x}`;');
  });
});
