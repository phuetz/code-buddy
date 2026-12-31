/**
 * Speech sanitizer — the gate before ANY text is synthesized and sent to the speakers.
 *
 * The companion occasionally produces text that is fine to LOG but wrong to SPEAK:
 *   - leaked model control tokens / thinking blocks (`<think>`, `<|im_start|>`, GLM full-width…);
 *   - foreign-script contamination: a local model drifts mid-reply into CJK/Hangul — often a
 *     self-instruction it should never have emitted. Observed live, a French reply ending in
 *     "…tu peux<CJK>" ("…extend the sentence to make it more fluent"). A French Piper voice cannot
 *     pronounce that run, so the speaker plays garbage.
 *
 * `prepareSpeech()` strips both, then applies a "does this still say something?" floor (some
 * Latin letters or digits must remain). It returns the cleaned line, or `null` to stay silent.
 *
 * It deliberately does NOT try to catch *well-formed* nonsense (grammatical but hallucinated) —
 * that needs an LLM and per-utterance latency; this gate is deterministic and $0. Err toward
 * speaking: for a companion a rare artifact is less bad than a wrongly-muted real reply, so only
 * clearly-unpronounceable scripts (CJK/Hangul) are stripped, not every non-Latin script.
 *
 * @module sensory/speech-sanitizer
 */
import { sanitizeModelOutput, stripInvisibleChars } from '../utils/output-sanitizer.js';
import { normalizeFrenchNumbers } from '../conversation/french-numbers.js';
import { normalizeSpokenForms, type SpokenTextOptions } from '../conversation/spoken-text.js';
export { frenchIntegerToWords, normalizeFrenchNumbers } from '../conversation/french-numbers.js';

/**
 * Runs of scripts a Latin-script (FR/EN) TTS voice cannot pronounce — in practice LLM
 * contamination rather than intended content: Han / Hiragana / Katakana / Hangul letters plus
 * CJK & full-width punctuation (U+3000–303F and U+FF00–FFEF, e.g. the full-width comma/period a
 * leaked Chinese clause carries). Stripped run-wise so the surrounding Latin text survives.
 */
const NON_LATIN_SCRIPT_RUN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF]+/gu;

/** The floor for "this still says something speakable": at least one letter or digit. */
const HAS_SPEAKABLE_CONTENT = /[\p{L}\p{N}]/u;
const EMOJI_RUN = /(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*)/gu;

function stripSpeechMarkdown(text: string): string {
  let output = text.replace(/```[\w-]*\n?/gu, '').replace(/```/gu, '');
  output = output.replace(/`([^`]+)`/gu, '$1');
  output = output.replace(/\*\*([^*]+)\*\*/gu, '$1').replace(/\*([^*]+)\*/gu, '$1');
  output = output.replace(/__([^_]+)__/gu, '$1').replace(/_([^_]+)_/gu, '$1');
  output = output.replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1');
  output = output.replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1');
  output = output.replace(/^\s{0,3}#{1,6}\s+/gmu, '');
  output = output.replace(/^\s*>\s?/gmu, '');
  output = output.replace(/[*_`#>~]/gu, '');
  return output;
}

/** Remove runs of unpronounceable (for a Latin voice) foreign script, leaving a space behind. */
export function stripForeignScript(text: string): string {
  return text.replace(NON_LATIN_SCRIPT_RUN, ' ');
}

/**
 * Clean a line for TTS. Returns the speakable text, or `null` when nothing meaningful remains
 * (empty, only punctuation/symbols/emoji, or only foreign-script / leaked-token residue) so the
 * caller can stay silent.
 */
export function prepareSpeech(raw: string, options: SpokenTextOptions = {}): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let t = sanitizeModelOutput(raw);
  t = stripInvisibleChars(t);
  t = t.replace(/^\s*(?:[-*+•▪◦‣]|\d+[.)])\s+/gmu, '');
  t = t.replace(/<[^>]*>/gu, ' ');
  t = stripSpeechMarkdown(t);
  t = t.replace(EMOJI_RUN, ' ');
  // Keep ellipses and attack interjections: expressive renderers use them as prosody controls.
  t = t.replace(/!+/gu, '!').replace(/\?+/gu, '?');
  // Lists and standalone dashes become pauses, without breaking compounds such
  // as "peut-être" or the hyphens produced by French number words.
  t = t.replace(/\s+[–—-]\s+/gu, ', ');
  t = t.replace(/\s*\n\s*,\s*/gu, ', ');
  t = t.replace(/\n+/gu, '. ');
  // Replace foreign runs with a space (never ''), so Latin words on either side don't get glued
  // ("bonjour，utilisateur"), then apply the bounded French pronunciation rules shared by every path.
  t = stripForeignScript(t);
  t = normalizeSpokenForms(t, options);
  t = normalizeFrenchNumbers(t);
  t = t.replace(/\b([A-ZÀ-ÖØ-Þ]{2,4})\b/gu, (sigle) => [...sigle].join(' '));
  t = t.replace(/\s{2,}/gu, ' ').replace(/\.\s*\./gu, '.').replace(/,\s*\./gu, '.').replace(/^\s*[,.;:]+\s*/u, '').trim();
  if (!t) return null;
  if (!HAS_SPEAKABLE_CONTENT.test(t)) return null;
  return t;
}
