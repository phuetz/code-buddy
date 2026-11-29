/**
 * Chasse aux bogues du 2026-11-09 — zone ui-conversation.
 *
 * Défaut affirmé : `@search:'…'` et `@symbol:…` placent la saisie brute dans
 * une ligne de commande exécutée par `exec` (donc /bin/sh). Une substitution
 * de commande `$( … )` s'exécute alors avant rg, sans confirmation.
 *
 * Comportement CORRECT affirmé ici : la requête n'est qu'un argument de rg,
 * aucune commande glissée dans la mention ne doit s'exécuter.
 *
 * Un faux `rg` (sortie immédiate, code 1) est placé en tête du PATH : le vrai
 * rg, lancé par exec avec un stdin en tube jamais fermé, lit stdin et ne rend
 * jamais la main. Le shell fait la substitution AVANT de chercher rg, donc le
 * faux binaire ne change rien à ce qui est mesuré.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { processMentions } from '../../src/input/context-mentions.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe.skipIf(process.platform === 'win32')(
  'mentions @search / @symbol : aucune injection shell',
  () => {
    let scratch: string;

    beforeEach(() => {
      scratch = fs.realpathSync(makeTmpDir('cb-mention-inject-'));
      // Le motif @search exclut les guillemets et @symbol exclut les blancs :
      // le chemin du marqueur doit en être exempt pour que la charge passe.
      expect(scratch).not.toMatch(/["'\s]/);
      const fakeBin = path.join(scratch, 'bin');
      fs.mkdirSync(fakeBin);
      const fakeRg = path.join(fakeBin, 'rg');
      fs.writeFileSync(fakeRg, '#!/bin/sh\nexit 1\n');
      fs.chmodSync(fakeRg, 0o755);
      vi.stubEnv('PATH', `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      removeTestDir(scratch);
    });

    it("@search:'$(touch …)' ne lance pas la commande substituée", async () => {
      const marker = path.join(scratch, 'pwn-search');
      await processMentions(`cherche @search:'$(touch ${marker})'`, { projectRoot: scratch });
      expect(
        fs.existsSync(marker),
        `la substitution de commande de @search a créé ${marker}`,
      ).toBe(false);
    });

    it('@symbol:$(touch${IFS}…) ne lance pas la commande substituée', async () => {
      const marker = path.join(scratch, 'pwn-symbol');
      await processMentions(`explique @symbol:$(touch\${IFS}${marker})`, { projectRoot: scratch });
      expect(
        fs.existsSync(marker),
        `la substitution de commande de @symbol a créé ${marker}`,
      ).toBe(false);
    });
  },
);
