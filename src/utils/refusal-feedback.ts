import { stripVTControlCharacters } from 'node:util';

const MAX_FEEDBACK_CHARS = 500;
const graphemes = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : undefined;

const ESC = '\x1b';
const terminalSequence = new RegExp([
  /[\x90\x98\x9d-\x9f][^\x9c]*(?:\x9c|$)/.source, // control string
  /\x9b[0-?]*[ -/]*[@-~]?/.source, // CSI
  ESC + '[ -/]+[0-~]?', // ESC with intermediate bytes
  ESC + `(?=[${ESC}\x90\x98\x9b\x9d-\x9f])`, // orphan ESC before another sequence
].join('|'), 'g');

/** One bounded line of untrusted feedback. Strip control strings before
 * stripVTControlCharacters can consume only their introducer (e.g. OSC). */
export function refusalFeedback(feedback = ''): string {
  // Normalize seven-bit introducers and string terminators to C1 before
  // removing control strings. A CSI or ESC can end before its final byte.
  const prefix = feedback.slice(0, 4096)
    .replaceAll('\x1b]', '\x9d').replaceAll('\x1bP', '\x90').replaceAll('\x1bX', '\x98')
    .replaceAll('\x1b^', '\x9e').replaceAll('\x1b_', '\x9f').replaceAll('\x1b[', '\x9b')
    .replaceAll('\x1b\\', '\x9c').replaceAll('\x07', '\x9c')
    .replace(terminalSequence, '');
  const line = stripVTControlCharacters(prefix)
    .replace(/(?<![\p{L}\p{M}\p{N}\p{P}\p{S}])[\u200c\u200d]|[\u200c\u200d](?![\p{L}\p{N}\p{P}\p{S}])/gu, '')
    .replace(/(?!\p{Join_Control}|\p{Variation_Selector})(?:\p{Cf}|\p{Default_Ignorable_Code_Point})/gu, '')
    .replace(/\p{Cs}/gu, '�')
    .replace(/[\p{Cc}\s]+/gu, ' ').trim();
  const visible = /[\p{L}\p{N}\p{P}\p{S}]/u;
  if (!visible.test(line)) return '';
  const points = Array.from(line);
  if (points.length <= MAX_FEEDBACK_CHARS) return line;
  let end = 0;
  let count = 0;
  for (const part of graphemes?.segment(line) ?? line) {
    const segment = typeof part === 'string' ? part : part.segment;
    count += Array.from(segment).length;
    if (count >= MAX_FEEDBACK_CHARS) break;
    end += segment.length;
  }
  // Only split a grapheme if the very first one exceeds the available space.
  const head = end ? line.slice(0, end) : points.slice(0, MAX_FEEDBACK_CHARS - 1).join('');
  return visible.test(head) ? head.trimEnd().replace(/[\u200c\u200d]$/, '') + '…' : '';
}
