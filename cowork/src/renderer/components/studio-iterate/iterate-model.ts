import type { StudioErrorExplanation } from '../studio/studio-error-model.js';
import type { ChatAction } from '../studio/chat-actions.js';

export type StudioMessageRole = 'user' | 'assistant';

export interface StudioMessage {
  id: string;
  role: StudioMessageRole;
  text: string;
  streaming?: boolean;
  /** Message d'erreur du fournisseur reconnu : la bulle écrit une phrase et propose une action. */
  problem?: StudioErrorExplanation;
  /**
   * Consigne fabriquée par App Studio (Verify, correction, suite du plan…) : la bulle écrit son libellé
   * au rendu, dans la langue active ; `text` ne porte alors que la demande éventuelle de l'utilisateur.
   */
  action?: ChatAction;
  /** Texte réellement envoyé au modèle, consultable replié (« Détails techniques »). */
  details?: string;
}

export type ChangeKind = 'added' | 'modified' | 'deleted';

export interface StudioFileChange {
  path: string;
  kind: ChangeKind;
}

export type PreviewDevice = 'desktop' | 'tablet' | 'mobile';

/** Lifecycle of the live app preview (bolt.new-style dev server). */
export type PreviewStatus = 'idle' | 'starting' | 'running' | 'dead';

export interface ChangeSummary {
  added: number;
  modified: number;
  deleted: number;
}

export function summarizeChanges(changes: readonly StudioFileChange[]): ChangeSummary {
  return changes.reduce<ChangeSummary>(
    (summary, change) => {
      summary[change.kind] += 1;
      return summary;
    },
    { added: 0, modified: 0, deleted: 0 },
  );
}

export function deviceWidth(device: PreviewDevice): number {
  switch (device) {
    case 'mobile':
      return 390;
    case 'tablet':
      return 768;
    case 'desktop':
      return 1280;
  }
}

export function lastAssistantMessage(messages: readonly StudioMessage[]): StudioMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'assistant') {
      return message;
    }
  }

  return undefined;
}
