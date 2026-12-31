/** How a model name is compared with a pattern of the capability table. */

/** Tags de routage que les passerelles accolent au nom (`:free`, `:batch`…) — ce n'est pas une taille. */
const ROUTING_TAGS = /:(free|batch|nitro|floor|online|exacto|latest)$/i;

/**
 * Nom « nu » d'un modèle : sans préfixe fournisseur (`moonshotai/kimi-k3` → `kimi-k3`) ni tag
 * de routage (`minimax/minimax-m3:free` → `minimax-m3`). Les passerelles servent les mêmes poids
 * sous des préfixes différents ; c'est le second essai de `getModelToolConfig` quand le nom
 * complet ne correspond à aucun motif. Un tag de taille Ollama (`qwen3.8:27b`) est conservé.
 */
export function bareModelName(modelName: string): string {
  const trimmed = modelName.trim();
  const bare = trimmed.slice(trimmed.lastIndexOf('/') + 1).replace(ROUTING_TAGS, '');
  return bare || trimmed;
}

/** Match a model name against a pattern with glob-like wildcards. */
export function matchModel(modelName: string, pattern: string): boolean {
  // Escape regex metacharacters FIRST (except the glob wildcards * and ?), THEN
  // expand the wildcards. Without escaping, a literal '.' in a version pattern
  // like `gpt-5.5` / `gpt-4.1` acted as regex "any char" and could match the
  // wrong family (e.g. `gpt-4.1` matching `gpt-4o1`), assigning a model the
  // wrong context/output caps.
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  // `*` never crosses a `/`: a generic family such as `deepseek*` or `mistral*`
  // must not swallow `deepseek/deepseek-v4-pro` or `mistralai/mistral-large` on
  // the FULL name with its conservative local-runtime caps. Vendor-prefixed
  // names are matched on their bare name in a second pass (see findConfigMatch),
  // where the hosted families declared above take precedence.
  const regex = new RegExp('^' + escaped.replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$', 'i');
  return regex.test(modelName);
}
