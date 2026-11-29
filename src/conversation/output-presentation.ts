import { outputPresentationConfig } from '../config/output-presentation.js';
import { prepareSpeech } from '../sensory/speech-sanitizer.js';
import type { SpokenTextOptions } from './spoken-text.js';
export type OutputMode = 'written' | 'spoken';
export interface OutputTurn { surface?: string; voiceInput?: boolean; outputMode?: OutputMode; env?: Record<string, string | undefined> }
export function resolveOutputMode(turn: OutputTurn): OutputMode {
  if (turn.outputMode) return turn.outputMode;
  const config = outputPresentationConfig(turn.env);
  if (config.CODEBUDDY_OUTPUT_MODE !== 'auto') return config.CODEBUDDY_OUTPUT_MODE;
  const surface = turn.voiceInput && turn.surface === 'telegram' ? 'telegram-voice' : turn.surface;
  return surface && config.CODEBUDDY_OUTPUT_SPOKEN_SURFACES.split(',').map((s) => s.trim()).includes(surface) ? 'spoken' : 'written';
}
/** Written output is intentionally an identity operation, including whitespace. */
export function renderOutput(text: string, mode: OutputMode, options: SpokenTextOptions = {}): string {
  return mode === 'written' ? text : prepareSpeech(text, options) ?? '';
}
export const SPOKEN_OUTPUT_GUIDANCE = 'Tu parles à voix haute. Réponds en phrases courtes, l’essentiel d’abord, sans listes, Markdown, symboles ni liens. Dis les heures, dates et unités en mots.';
