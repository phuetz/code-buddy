/**
 * Erreurs du fournisseur de modèle, telles qu'elles arrivent dans la bulle de
 * l'assistant : `CodeBuddy API error: fetch failed` (moteur Code Buddy),
 * `**Error**: …` (exécuteur d'agent, parfois avec un habillage chinois).
 *
 * Fonction pure : elle ne fait que CLASSER ; la phrase et l'action sont écrites
 * par le composant, dans la langue active. Le texte d'origine est conservé
 * (`raw`) pour rester consultable : une cause n'est jamais remplacée par une
 * jolie phrase qui la cacherait.
 */
export type StudioErrorKind = 'network' | 'auth' | 'rate-limit' | 'server';

export interface StudioErrorExplanation {
  kind: StudioErrorKind;
  /** Texte d'origine, intact. */
  raw: string;
}

/**
 * Une réponse n'est une erreur que si elle COMMENCE comme une erreur : une
 * réponse qui explique un « fetch failed » dans du code n'en est pas une.
 */
const ERROR_PREFIX = /^\s*(?:\*\*Error\*\*\s*:|Sorry, I encountered an error\s*:|Code ?Buddy API error)/i;

const RULES: ReadonlyArray<{ kind: StudioErrorKind; pattern: RegExp }> = [
  { kind: 'auth', pattern: /\b40[13]\b|unauthori[sz]ed|invalid api key|incorrect api key|authentication|认证失败/i },
  { kind: 'rate-limit', pattern: /\b429\b|rate limit|too many requests|quota|限流/i },
  { kind: 'server', pattern: /\b5\d{2}\b|overloaded|service unavailable|internal (?:server )?error|上游服务异常/i },
  {
    kind: 'network',
    pattern:
      /fetch failed|connection error|connection (?:refused|reset|closed|timed out)|econn\w+|enotfound|eai_again|etimedout|socket hang up|other side closed|network|timed out|网络连接中断/i,
  },
];

export function explainStudioError(text: string): StudioErrorExplanation | null {
  if (!ERROR_PREFIX.test(text)) return null;
  const rule = RULES.find((candidate) => candidate.pattern.test(text));
  return rule ? { kind: rule.kind, raw: text } : null;
}
