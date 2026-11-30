/**
 * The headless "empty response" check searched the whole answer for the
 * phrase "empty provider response" / "réponse vide du fournisseur". An answer
 * that merely QUOTES it (explaining a log line, debugging Code Buddy itself)
 * was treated as empty: exit 1, nothing on stdout, the answer lost. Only the
 * agent's own error report (which starts with the phrase) is empty.
 */
import { describe, it, expect } from 'vitest';
import { isHeadlessFinalResponseEmpty, resolveHeadlessResultExitCode } from '../../src/cli/headless-options.js';

describe('headless empty-response detection', () => {
  it.each([
    'The log line "Empty provider response: no text or tool calls" means the model returned nothing; raise the timeout.',
    'Le message « réponse vide du fournisseur » apparaît quand le modèle ne renvoie rien.',
  ])('keeps an answer that quotes the phrase: %s', (answer) => {
    expect(isHeadlessFinalResponseEmpty(answer)).toBe(false);
    expect(resolveHeadlessResultExitCode(answer)).toBe(0);
  });

  it.each([
    '',
    '   ',
    'Sorry, I encountered an error: Empty provider response: no text or tool calls. Check the model and provider logs, then retry.',
    'Réponse vide du fournisseur.',
  ])('still treats %j as empty', (answer) => {
    expect(isHeadlessFinalResponseEmpty(answer)).toBe(true);
    expect(resolveHeadlessResultExitCode(answer)).toBe(1);
  });
});
