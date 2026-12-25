/**
 * Jonction pour les tests qui remplacent tout `child_process`.
 *
 * Avant une commande Git qui peut convertir le contenu, `src/utils/git-safety.ts`
 * lit les pilotes de filtre configurés
 * (`git config --null --name-only --get-regexp ^filter\.`), par
 * `execFileSync('git', …)`. Un mock global de `child_process` ne connaît pas cet
 * appel : ces aides simulent un dépôt sans filtre (git config sort en code 1),
 * comme un vrai dépôt de test, sans changer ce que les tests vérifient.
 */

/** Vrai pour la sonde en lecture seule des filtres Git de git-safety. */
export function isGitFilterProbe(file: unknown, args: unknown): boolean {
  if (file !== 'git' || !Array.isArray(args)) return false;
  const words = args.map(String);
  return words.includes('config') && words.includes('--get-regexp') && words.includes('^filter\\.');
}

/** Réponse de `git config --get-regexp` quand aucune clé ne correspond. */
export function throwNoGitFilterConfigured(): never {
  throw Object.assign(new Error('git config: aucun pilote de filtre configuré'), { status: 1 });
}

/**
 * Implémentation d'`execFileSync` pour un mock global : la sonde des filtres
 * répond « aucun filtre », tout autre appel échoue comme l'ancien mock absent.
 */
export function execFileSyncWithoutGitFilters(file: unknown, args?: unknown): never {
  if (isGitFilterProbe(file, args)) throwNoGitFilterConfigured();
  throw new TypeError('execFileSync is not mocked for this call');
}
