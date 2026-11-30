/**
 * Gardes de navigation (plan Cowork 2.4, étape E7, reprise 4).
 *
 * Une navigation ferme les surcouches transitoires (`navigation-overlays.ts`). Une surcouche qui porte
 * une saisie non enregistrée ou une opération en cours le déclare ici ; la navigation demande alors
 * une confirmation AVANT de changer quoi que ce soit. Refus : ni la destination, ni la session
 * active, ni la surcouche, ni sa saisie ne changent.
 *
 * Module pur : pas de store, pas de React, pas d'i18n. Le message, déjà traduit, est fourni par le
 * composant qui déclare la garde (il a `t`).
 *
 * Un GESTE d'interface qui fait plus qu'une navigation (choisir une session puis aller à Fils, fermer
 * son panneau d'origine…) passe par `runGuardedNavigation` : la confirmation précède sa PREMIÈRE
 * mutation, sinon ce qui la précède échappe au refus (logo de la barre de titre, contre-revue de
 * e66497a183) et ce qui la suit s'exécute malgré lui (volet vocal, contre-revue de la reprise 4).
 */

const blockers = new Map<string, string>();
/** > 0 pendant un geste déjà confirmé : ses navigations internes ne redemandent pas. */
let confirmedGesture = 0;

/** Déclare (`message` non nul) ou retire (`null`) la garde d'une surcouche. */
export function setNavigationBlocker(id: string, message: string | null): void {
  if (message) blockers.set(id, message);
  else blockers.delete(id);
}

/** Messages des gardes actives, sans doublon (plusieurs surcouches partagent le même texte). */
export function activeNavigationBlockers(): string[] {
  return [...new Set(blockers.values())];
}

/**
 * `true` si la navigation peut avoir lieu. Sans garde active, rien n'est demandé. Sinon une seule
 * confirmation, l'idiome déjà employé dans le renderer (`window.confirm`).
 */
export function confirmNavigation(ask: (message: string) => boolean = (m) => window.confirm(m)): boolean {
  if (confirmedGesture > 0) return true;
  const messages = activeNavigationBlockers();
  if (messages.length === 0) return true;
  return ask(messages.join('\n\n'));
}

/**
 * Exécute un geste qui navigue comme UN tout : une seule confirmation, AVANT toute mutation. Refus :
 * `action` ne s'exécute pas, rien ne change, retour `false`. Acceptation : `action` s'exécute en
 * entier, ses navigations ne redemandent pas. `action` doit être synchrone : ce qui suit un `await`
 * n'est plus couvert par la confirmation.
 */
export function runGuardedNavigation(
  action: () => void,
  ask?: (message: string) => boolean,
): boolean {
  if (!confirmNavigation(ask)) return false;
  confirmedGesture += 1;
  try {
    action();
  } finally {
    confirmedGesture -= 1;
  }
  return true;
}

/** Pour les tests : aucune garde ne survit d'un cas à l'autre. */
export function clearNavigationBlockers(): void {
  blockers.clear();
  confirmedGesture = 0;
}
