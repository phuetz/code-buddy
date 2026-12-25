/**
 * Chasse aux bugs 2026-11-09 — reproduction.
 *
 * Une section « *** Update File » dont le premier bloc n'a pas de ligne « @@ »
 * ne doit pas être annoncée « Updated » sans rien changer : soit le bloc est
 * appliqué (format Codex : le premier bloc peut omettre « @@ »), soit l'appel
 * échoue. Le succès silencieux est le défaut.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApplyPatchTool } from '../../src/tools/apply-patch.js';
import { removeTestDir } from '../helpers/tmp.js';

describe('apply_patch — Update File sans ligne @@', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-apply-patch-sans-arobase-')));
  });

  afterEach(async () => {
    await removeTestDir(dir);
  });

  it("n'annonce pas « Updated » sans appliquer le bloc", async () => {
    const target = path.join(dir, 'a.txt');
    fs.writeFileSync(target, 'alpha\nbeta\ngamma\n');

    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      ' alpha',
      '-beta',
      '+BETA',
      ' gamma',
      '*** End Patch',
    ].join('\n');

    const result = await new ApplyPatchTool().execute({ patch }, dir);
    const after = fs.readFileSync(target, 'utf-8');

    // Comportement correct : succès ⇒ le fichier a changé ; sinon échec explicite.
    const silentSuccess = result.success && after === 'alpha\nbeta\ngamma\n';
    expect(
      silentSuccess ? `succès annoncé « ${result.output ?? ''} » mais fichier inchangé` : 'cohérent',
    ).toBe('cohérent');
    if (result.success) {
      expect(after).toBe('alpha\nBETA\ngamma\n');
    } else {
      expect(after).toBe('alpha\nbeta\ngamma\n');
    }
  });
});
