// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import i18n from '../src/renderer/i18n/config';

describe('M02 document language', () => {
  it('sets lang during initialization', () => {
    expect(document.documentElement.lang).toBe(i18n.resolvedLanguage);
  });
  it.each(['fr', 'en', 'zh'])('updates lang to %s', async (language) => {
    await i18n.changeLanguage(language);
    expect(document.documentElement.lang).toBe(language);
  });
});
