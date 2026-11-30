/**
 * Langue des consignes qu'App Studio fabrique pour le modèle : celle de l'interface.
 *
 * Le français et l'anglais ont leur texte complet. Le chinois reçoit le texte anglais, précédé d'une
 * ligne qui demande des réponses en chinois simplifié (réduction de périmètre assumée : ces consignes
 * techniques ne sont pas traduites en chinois ; la bulle du chat, elle, affiche toujours un libellé
 * traduit — voir chat-actions.ts). Aucune valeur par défaut française : sans langue connue, l'anglais,
 * langue par défaut de l'application.
 */
export type PromptLang = 'en' | 'fr' | 'zh';

export function promptLang(language: string | undefined | null): PromptLang {
  const lng = (language ?? '').toLowerCase();
  if (lng.startsWith('fr')) return 'fr';
  if (lng.startsWith('zh')) return 'zh';
  return 'en';
}

/** Langue du corps des consignes : le chinois reprend le corps anglais. */
export function bodyLang(lang: PromptLang): 'en' | 'fr' {
  return lang === 'fr' ? 'fr' : 'en';
}

/** Ligne de langue de réponse, ajoutée après l'en-tête pour le chinois seulement. */
export function replyLanguageLine(lang: PromptLang): string | null {
  return lang === 'zh' ? 'Write all your replies, summaries and plan titles in Simplified Chinese (简体中文).' : null;
}
