/**
 * C3 (vague 2, 24/11/2026) : la suite ne doit rien laisser dans le `_qa/` de l'arbre de
 * travail. `_qa/` est le dossier QA ignoré des opérateurs et de la flotte (HOME isolés,
 * preuves) : 24 dossiers y restaient après les 79 fichiers de test qui l'utilisaient,
 * soit des parents fixes partagés (`_qa/gk10/home`…) laissés vides, soit des fixtures
 * jamais supprimées (`_qa/gk23/work/cli-*`, `_qa/device-auth/stores/case-*`…).
 *
 * Fonctions pures, sans dépendance à Vitest : la garde globale les appelle hors du
 * runtime de test, et `qa-leftovers.test.ts` les vérifie sur un dossier jetable.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';

/** Entrées de premier niveau de `dir` ; un dossier absent donne une liste vide. */
export function listTopLevelEntries(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Entrées présentes après la suite mais absentes avant : ce que la suite a laissé. */
export function leftoverEntries(before: readonly string[], after: readonly string[]): string[] {
  const known = new Set(before);
  return after.filter(entry => !known.has(entry));
}

export function formatLeftovers(qaRoot: string, leftovers: readonly string[]): string {
  return (
    `qa-leftovers guard: la suite Vitest a laissé ${leftovers.length} entrée(s) dans ${qaRoot} ` +
    '(absentes avant la suite). Créer les fixtures par makeTmpDir(prefix, repoScratchRoot(repo)) ' +
    'ou os.tmpdir(), une par fichier, et les supprimer (removeTestDir) — voir ' +
    'tests/hygiene/qa-leftovers.ts.\n' +
    leftovers.map(entry => `  ${path.join(qaRoot, entry)}`).join('\n')
  );
}
