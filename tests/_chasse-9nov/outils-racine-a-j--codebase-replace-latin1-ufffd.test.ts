/**
 * Chasse aux bogues du 2026-11-09 — reproduction.
 *
 * Défaut affirmé : `codebaseReplace` (src/tools/codebase-replace-tool.ts:174)
 * lit le fichier avec `fs.readFileSync(filePath, 'utf-8')`, décodage non
 * strict qui remplace chaque octet UTF-8 invalide par U+FFFD ; seule la
 * présence d'un octet NUL l'écarte (:180), puis le texte dégradé est réécrit
 * (:229). Les autres outils d'édition passent par `decodeStrictUtf8` /
 * `binaryRefusalMessage` (src/utils/edit-safety.ts), qui ferment justement
 * cette corruption.
 *
 * Ce test affirme le comportement CORRECT : un fichier latin-1 n'est pas
 * réécrit avec des U+FFFD ; il est laissé intact (refus) ou ses octets hors
 * motif sont conservés.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { codebaseReplace } from '../../src/tools/codebase-replace-tool.js';

// « café foo\n » en latin-1 : 0xE9 seul n'est pas de l'UTF-8 valide.
const LATIN1_HEX = '636166e920666f6f0a';
// Mêmes octets avec « foo » → « bar », 0xE9 conservé.
const PRESERVED_HEX = '636166e9206261720a';

let work: string;
let previousCwd: string;

beforeEach(() => {
  previousCwd = process.cwd();
  work = makeTmpDir('cb-chasse-latin1-');
  fs.writeFileSync(path.join(work, 'latin.txt'), Buffer.from(LATIN1_HEX, 'hex'));
  process.chdir(work);
});

afterEach(() => {
  process.chdir(previousCwd);
  removeTestDir(work);
});

describe('codebase_replace sur un fichier non UTF-8', () => {
  it('ne remplace pas les octets latin-1 hors motif par U+FFFD', async () => {
    await codebaseReplace('foo', 'bar', { glob: 'latin.txt' });
    const afterHex = fs.readFileSync(path.join(work, 'latin.txt')).toString('hex');

    // U+FFFD encodé en UTF-8 = EF BF BD : il ne doit jamais apparaître.
    expect(afterHex).not.toContain('efbfbd');
    expect([LATIN1_HEX, PRESERVED_HEX]).toContain(afterHex);
  });
});
