/**
 * Unit tests for i18n System
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  t,
  setLocale,
  getLocale,
  isLocaleSupported,
  getSupportedLocales,
  resetI18n,
} from '../../src/i18n/index';

describe('i18n System', () => {
  beforeEach(() => {
    resetI18n();
  });

  afterEach(() => {
    resetI18n();
    // Clean up env vars
    delete process.env.CODEBUDDY_LOCALE;
    delete process.env.LANG;
    delete process.env.LC_ALL;
  });

  it('should return English strings by default', () => {
    setLocale('en');
    expect(t('common.yes')).toBe('Yes');
    expect(t('common.no')).toBe('No');
    expect(t('cli.welcome')).toBe('Welcome to Code Buddy!');
  });

  it('should return French strings when locale is fr', () => {
    setLocale('fr');
    expect(t('common.yes')).toBe('Oui');
    expect(t('common.no')).toBe('Non');
    expect(t('cli.welcome')).toContain('Bienvenue');
  });

  it('should interpolate parameters', () => {
    setLocale('en');
    const result = t('tools.executing', { tool: 'grep' });
    expect(result).toBe('Executing grep...');
  });

  it('should interpolate multiple parameters', () => {
    setLocale('en');
    const result = t('tools.failed', { tool: 'bash', error: 'timeout' });
    expect(result).toBe('bash failed: timeout');
  });

  it('should fall back to English for unsupported locales', () => {
    setLocale('de'); // stub locale
    expect(t('common.yes')).toBe('Yes'); // falls back to English
  });

  it('should auto-detect locale from CODEBUDDY_LOCALE env', () => {
    process.env.CODEBUDDY_LOCALE = 'fr';
    resetI18n(); // Reset auto-detection
    expect(getLocale()).toBe('fr');
    expect(t('common.yes')).toBe('Oui');
  });

  it('ignores LANG and LC_ALL without an explicit locale', () => {
    delete process.env.CODEBUDDY_LOCALE;
    process.env.LANG = 'fr_FR.UTF-8';
    process.env.LC_ALL = 'fr_FR.UTF-8';
    resetI18n();
    expect(getLocale()).toBe('en');
    expect(t('common.yes')).toBe('Yes');
  });

  it('should return en for unsupported locale in env', () => {
    process.env.CODEBUDDY_LOCALE = 'ko';
    resetI18n();
    expect(getLocale()).toBe('en');
  });

  it('should list all supported locales', () => {
    const locales = getSupportedLocales();
    expect(locales).toContain('en');
    expect(locales).toContain('fr');
    expect(locales).toContain('de');
    expect(locales).toContain('es');
    expect(locales).toContain('ja');
    expect(locales).toContain('zh');
    expect(locales).toHaveLength(6);
  });

  it('should validate locale support', () => {
    expect(isLocaleSupported('en')).toBe(true);
    expect(isLocaleSupported('fr')).toBe(true);
    expect(isLocaleSupported('ko')).toBe(false);
    expect(isLocaleSupported('pt')).toBe(false);
  });
});


describe('CLI locale selection', () => {
  it('uses English regardless of the operating system locale until explicitly selected', async () => {
    const { initializeCliLocale, getLocale, t } = await import('../../src/i18n/index.js');
    initializeCliLocale({ LANG: 'fr_FR.UTF-8', LC_ALL: 'fr_FR.UTF-8' });
    expect(getLocale()).toBe('en');
    expect(t('confirmation.feedback_option')).toContain('/deny <reason>');
    initializeCliLocale({ CODEBUDDY_LOCALE: 'fr' });
    expect(t('confirmation.feedback_option')).toContain('/deny <motif>');
    initializeCliLocale({});
  });
});
