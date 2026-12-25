/**
 * Lisa selfie presentation tier and style hints.
 *
 * Shared by generation and cache ingest without either module importing the other.
 */

import type { LisaAvatarMood } from '../lora/lisa-avatar-bible.js';
import { normalizeVoiceInteractionText } from '../sensory/voice-interactions.js';

export type LisaSelfieMood = LisaAvatarMood;
export type LisaContentTier = 'safe' | 'sensual' | 'explicit';

/** Infer the requested presentation tier without weakening the explicit gate. */
export function inferLisaContentTier(text: string): LisaContentTier {
  const t = normalizeVoiceInteractionText(text);
  if (/\b(?:nue?|naked|explicit|porn|sexe?|sexuel|sexuelle)\b/.test(t)) {
    return 'explicit';
  }
  if (/\b(?:sexy|sensuell?e?s?|glamour|hot|coquine|audacieus)\b/.test(t)) {
    return 'sensual';
  }
  return 'safe';
}

export function resolveLisaContentTier(
  env: NodeJS.ProcessEnv = process.env,
  requestedTier?: string,
): LisaContentTier {
  const requested = (requestedTier ?? env.CODEBUDDY_LISA_CONTENT_TIER)?.trim().toLowerCase();
  if (requested === 'sensual') return 'sensual';
  if (requested === 'explicit'
    && env.CODEBUDDY_ADULT_CONTENT_ENABLED?.trim().toLowerCase() === 'true') {
    return 'explicit';
  }
  return 'safe';
}

const STYLE_HINTS: Array<{ style: LisaSelfieMood; re: RegExp }> = [
  { style: 'wet-selfie', re: /\b(?:plage|beach|mer|ocean|océan|piscine|wet|mouill)\b/ },
  { style: 'street-rain', re: /\b(?:pluie|rain|street|rue|manteau|city)\b/ },
  { style: 'neon-skate', re: /\b(?:n[eé]on|skate|nuit|cyber)\b/ },
  { style: 'studio', re: /\b(?:studio|beauty)\b/ },
  { style: 'soft-editorial', re: /\b(?:pull|sweater|hoodie|blouse|chemise|editorial|pyjama|pajamas?)\b/ },
  { style: 'tender', re: /\b(?:tendre|douce|tender)\b/ },
  { style: 'playful', re: /\b(?:espi[eè]gle|playful|rigol)\b/ },
  { style: 'bold', re: /\b(?:audacieus|bold|glamour)\b/ },
  { style: 'calm', re: /\b(?:calme|calm)\b/ },
];

/** Map a FR/EN look request onto a cached presentation style, if any. */
export function inferLisaSelfieStyle(text: string): LisaSelfieMood | undefined {
  const t = normalizeVoiceInteractionText(text);
  if (!t) return undefined;
  for (const hint of STYLE_HINTS) {
    if (hint.re.test(t)) return hint.style;
  }
  return undefined;
}
