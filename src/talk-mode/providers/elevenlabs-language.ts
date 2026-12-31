/**
 * `language_code` (ISO 639-1, deux lettres) est accepté par Flash/Turbo v2.5,
 * v3 et v4. `eleven_multilingual_v2` le refuse : l'envoyer fait échouer la
 * requête. Un code à trois lettres (« eng »), un libellé (« french ») ou un
 * code régional (« fr-FR ») n'est pas transmis : l'API l'ignore ou le refuse.
 */
const LANGUAGE_CAPABLE_MODELS = new Set([
  'eleven_flash_v2_5',
  'eleven_turbo_v2_5',
  'eleven_v3',
  'eleven_v3_conversational',
  'eleven_v4',
  'eleven_v4_turbo',
]);

export function elevenLabsLanguageField(
  modelId: string,
  language: string | undefined | null,
): string | undefined {
  if (!LANGUAGE_CAPABLE_MODELS.has(modelId.trim().toLowerCase())) return undefined;
  const code = (language ?? '').trim().toLowerCase();
  if (!/^[a-z]{2}$/.test(code)) return undefined;
  return code;
}
