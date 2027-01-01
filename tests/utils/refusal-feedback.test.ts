import { expect, it, vi } from 'vitest';

it.each([undefined, {}])('loads and bounds feedback without Intl.Segmenter %#', async intl => {
  vi.resetModules();
  vi.stubGlobal('Intl', intl);
  try {
    const { refusalFeedback } = await import('../../src/utils/refusal-feedback.js');
    expect(refusalFeedback('OK\nici')).toBe('OK ici');
    expect(refusalFeedback('🙂'.repeat(501))).toBe('🙂'.repeat(499) + '…');
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});

it.each(['\x1b[31;', '\x9b?25;', '\x1b(', '\x1b#'])('strips interrupted terminal sequences %#', async start => {
  const { refusalFeedback } = await import('../../src/utils/refusal-feedback.js');
  expect(refusalFeedback('ok' + start + '\nStop')).toBe('ok Stop');
  expect(refusalFeedback('ok' + start + '\x1b[0mStop')).toBe('okStop');
  expect(refusalFeedback('ok' + start + '\u202eStop')).toBe('okStop');
  expect(refusalFeedback('ok' + start)).toBe('ok');
  expect(refusalFeedback('ok\x1b[31\nStop\x1b(B!')).toBe('ok Stop!');
});

it('does not reassemble an escape across a removed sequence', async () => {
  const { refusalFeedback } = await import('../../src/utils/refusal-feedback.js');
  expect(refusalFeedback('ok\x1b\x1b[0mHello')).toBe('okHello');
  expect(refusalFeedback('ok\x1b\x9b0m[31\nStop')).toBe('ok[31 Stop');
  expect(refusalFeedback('ok\x1b\x1b]title\x07]0;x\x07Stop')).toBe('ok]0;x Stop');
  expect(refusalFeedback('\x1b'.repeat(4090) + '\x1b[0mOKlate')).toBe('OK');
});

it('keeps visible feedback for a single oversized grapheme', async () => {
  const { refusalFeedback } = await import('../../src/utils/refusal-feedback.js');
  const giant = 'a' + '\u0301'.repeat(500);
  expect(refusalFeedback(giant)).toBe(giant.slice(0, 499) + '…');
  expect(refusalFeedback('\u0301'.repeat(501) + 'a')).toBe('');
});
