/**
 * Chasse aux bogues du 2026-11-09 — zone contexte-memoire.
 *
 * Défaut affirmé : `LocalUserModel.accept()` pose `previous.supersededBy = obs.id`
 * sur la préférence acceptée que la nouvelle contredit ; `discard()` passe
 * ensuite la nouvelle à 'discarded' sans lever ce `supersededBy`. L'ancienne
 * préférence, jamais rejetée, reste masquée par une observation qui ne fait
 * plus partie du modèle : getAccepted() et summarize() la perdent.
 *
 * Ce test affirme le comportement CORRECT : rejeter B annule l'effet de
 * remplacement qu'il avait eu, A revient dans le modèle actif.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalUserModel, resetUserModels } from '../../src/memory/user-model.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('LocalUserModel.discard — remplacement annulé', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir('chasse-user-model-discard-');
    resetUserModels();
  });

  afterEach(() => {
    resetUserModels();
    removeTestDir(tmpDir);
  });

  it('rejeter la préférence qui en remplaçait une autre rend l’ancienne au modèle', () => {
    const model = new LocalUserModel(tmpDir);
    const a = model.observe({ kind: 'preference', content: 'Prefers concise answers' }).observation;
    model.accept(a.id, { reviewedBy: 'reviewer' });
    const b = model.observe({ kind: 'preference', content: 'Prefers detailed answers' }).observation;
    model.accept(b.id, { reviewedBy: 'reviewer' });

    // Préconditions : B a bien remplacé A.
    expect(model.get(a.id)?.supersededBy).toBe(b.id);
    expect(model.getAccepted('preference').map((o) => o.id)).toEqual([b.id]);

    model.discard(b.id, { reason: 'accepted by mistake' });

    // A n'a jamais été rejetée : elle doit revenir dans le modèle actif.
    expect(model.get(a.id)?.status).toBe('accepted');
    expect(model.getAccepted('preference').map((o) => o.id)).toEqual([a.id]);
    expect(model.summarize()).toContain('Prefers concise answers');

    // Et l'effet tient après relecture du fichier.
    expect(fs.existsSync(path.join(tmpDir, '.codebuddy', 'user-model.json'))).toBe(true);
    const reloaded = new LocalUserModel(tmpDir);
    expect(reloaded.getAccepted('preference').map((o) => o.id)).toEqual([a.id]);
  });
});
