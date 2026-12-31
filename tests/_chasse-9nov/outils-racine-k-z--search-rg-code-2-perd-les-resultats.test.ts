/**
 * Chasse aux bogues 2026-11-09 — zone outils-racine-k-z.
 *
 * Défaut allégué : ripgrep sort avec le code 2 dès qu'une erreur survient
 * (ici « Permission denied » sur un fichier), même s'il a trouvé des
 * correspondances ailleurs. `SearchTool.executeRipgrep` n'accepte que 0 et 1
 * et rejette tout le reste sans analyser le JSON déjà reçu : la correspondance
 * de a.txt est perdue et la recherche échoue en entier.
 *
 * Ce test affirme le comportement CORRECT (échec signalé, a.txt présent).
 * Le témoin « tous lisibles » montre que la même recherche aboutit sans le
 * fichier illisible. Vrai binaire ripgrep, vrai système de fichiers, aucun mock.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { SearchTool } from '../../src/tools/search.js';

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe.skipIf(process.platform === 'win32' || isRoot)(
  'search : un fichier illisible ne doit pas jeter les correspondances trouvées (POSIX, non root : chmod 000 ne bloque pas root et ne s’applique pas sous Windows)',
  () => {
    let dir: string;
    let unreadable: string;

    beforeEach(() => {
      dir = makeTmpDir('chasse-search-rg2-');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'needle here\n');
      unreadable = path.join(dir, 'b.txt');
      fs.writeFileSync(unreadable, 'needle too\n');
    });

    afterEach(() => {
      try {
        fs.chmodSync(unreadable, 0o644);
      } catch {
        // déjà retiré
      }
      removeTestDir(dir);
    });

    it('témoin : tous les fichiers lisibles, la recherche aboutit', async () => {
      const tool = new SearchTool();
      tool.setCurrentDirectory(dir);
      const result = await tool.search('needle', { searchType: 'text' });
      expect(result.success).toBe(true);
      expect(result.output).toContain('a.txt');
    });

    it('b.txt en chmod 000 : échec explicite avec la correspondance de a.txt', async () => {
      fs.chmodSync(unreadable, 0o000);
      const tool = new SearchTool();
      tool.setCurrentDirectory(dir);
      const result = await tool.search('needle', { searchType: 'text' });
      expect(result.output).toContain('a.txt');
      expect.soft(result.error).toMatch(/incomplete/i);
      expect.soft(result.success).toBe(false);
      fs.chmodSync(unreadable, 0o644);
      const retry = await tool.search('needle', { searchType: 'text' });
      expect(retry.output).toContain('b.txt');
    });
  },
);
