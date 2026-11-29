/**
 * Notes de la barre d'état des tours d'App Studio (« Correction en cours… », fichiers remis en l'état…).
 *
 * Les modèles purs (`autoFixNote`, `revertNote`) produisent un CAS et ses paramètres, jamais une phrase :
 * la phrase est écrite ici, au rendu, dans la langue active. Une note déjà affichée suit donc un changement
 * de langue, et aucune phrase fixe d'une langue ne reste dans un modèle.
 */
import type { TFunction } from 'i18next';

export type BuildNote =
  | { kind: 'autoFix'; attempt: number; max: number }
  /** Fichiers verrouillés remis en l'état après un tour de construction. */
  | { kind: 'lockedReverted'; files: string }
  /** Écritures annulées après un tour en mode discussion. */
  | { kind: 'discussionReverted'; total: number; files: string };

/** Phrase de la note, dans la langue active. */
export function describeBuildNote(note: BuildNote | null, t: TFunction): string | null {
  if (!note) return null;
  switch (note.kind) {
    case 'autoFix':
      return t('studio.buildNote.autoFix', { attempt: note.attempt, max: note.max, defaultValue: 'Fixing… (attempt {{attempt}}/{{max}})' });
    case 'lockedReverted':
      return t('studio.buildNote.lockedReverted', { files: note.files, defaultValue: 'Locked file(s) restored: {{files}}.' });
    case 'discussionReverted':
      return t('studio.buildNote.discussionReverted', {
        total: note.total,
        files: note.files,
        defaultValue: 'Discussion mode: {{total}} change(s) reverted ({{files}}).',
      });
  }
}
