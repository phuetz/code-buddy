/**
 * Garde globale C3 : relève les entrées de `_qa/` et de `tmp/` (racine de
 * `repoScratchRoot`) avant qu'aucun fichier de test ne parte dans un fork, puis les compare
 * quand tous les forks ont fini (un afterAll de fichier ne le peut pas : les fichiers voisins
 * tournent en parallèle). Lecture seule : la garde n'efface rien, même un dossier vide —
 * elle nomme ce qui reste.
 *
 * Une entrée créée dans ces dossiers par un autre processus pendant la suite serait aussi
 * signalée : lancer la suite sur un arbre qui ne bouge pas (copie propre de validate, ou
 * HOME et preuves de mission créés avant le lancement).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatLeftovers, leftoverEntries, listTopLevelEntries } from './qa-leftovers.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const WATCHED_ROOTS = [path.join(REPO_ROOT, '_qa'), path.join(REPO_ROOT, 'tmp')];

export default function setup() {
  const before = WATCHED_ROOTS.map(root => listTopLevelEntries(root));
  return function teardown() {
    const reports = WATCHED_ROOTS.flatMap((root, index) => {
      const leftovers = leftoverEntries(before[index] ?? [], listTopLevelEntries(root));
      return leftovers.length === 0 ? [] : [formatLeftovers(root, leftovers)];
    });
    if (reports.length === 0) return;
    // Même raison que no-repo-writes-global-setup.ts : Vitest 4 journalise l'erreur d'un
    // teardown global sans la reporter dans le code de sortie.
    process.exitCode = 1;
    throw new Error(reports.join('\n'));
  };
}
