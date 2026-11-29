/**
 * Canal entre le dispatcher des commandes et l'interface Ink pour ouvrir le
 * sélecteur de `/resume`. L'interface s'abonne en montant ; hors interface
 * (headless, Cowork), personne n'écoute et le dispatcher affiche une liste.
 */
import type { ResumableSessionRow } from './handlers/resume-handler.js';

type SessionPickerListener = (rows: ResumableSessionRow[]) => void;

let listener: SessionPickerListener | null = null;

/** Abonne l'interface ; renvoie la fonction de désabonnement. */
export function onSessionPickerRequest(next: SessionPickerListener): () => void {
  listener = next;
  return () => {
    if (listener === next) listener = null;
  };
}

/** Demande l'ouverture du sélecteur. Faux quand aucune interface n'écoute. */
export function requestSessionPicker(rows: ResumableSessionRow[]): boolean {
  if (!listener) return false;
  listener(rows);
  return true;
}
