import { describe, expect, it } from 'vitest';
import { PolicyResolver } from '../../src/security/tool-policy/policy-resolver.js';
import { DEFAULT_POLICY_CONFIG } from '../../src/security/tool-policy/types.js';

const decide = (action: 'allow' | 'deny', value: string, file: string) => new PolicyResolver({
  ...DEFAULT_POLICY_CONFIG,
  globalRules: [{ group: 'group:fs', action, conditions: [{ type: 'path', value }], reason: 'under test' }],
}).resolve('view_file', { args: { path: file } });

describe('a ** path deny rule covers every depth', () => {
  it.each([
    ['**/.env', '.env'], ['**/.env', 'a/b/.env'], ['secrets/**', 'secrets/prod/key.pem'],
  ])('%s denies %s', (value, file) => {
    expect(decide('deny', value, file)).toMatchObject({ action: 'deny', reason: 'under test' });
  });

  it('does not widen what an allow rule covers', () => {
    expect(decide('allow', 'docs/**', 'docs/a/b.md').reason).not.toBe('under test');
  });
});

describe('a ** exclusion or confirmation also covers every depth', () => {
  const resolve = (rules: object[], file: string, defaultAction: 'allow' | 'deny' = 'allow') => new PolicyResolver({
    ...DEFAULT_POLICY_CONFIG, activeProfile: 'full', defaultAction, globalRules: rules as never,
  }).resolve('view_file', { args: { path: file } });
  const except = { group: 'group:fs', action: 'allow', reason: 'under test', conditions: [{ type: 'path', value: '**/.env', negate: true }] };
  const ask = { group: 'group:fs', action: 'confirm', reason: 'under test', conditions: [{ type: 'path', value: '**/.env' }] };

  it.each(['.env', 'a/b/.env'])('an allow rule that excludes it does not allow %s', (file) => {
    expect(resolve([except], file, 'deny').reason).not.toBe('under test');
  });
  it('still allows another file', () => {
    expect(resolve([except], 'a/b/notes.txt', 'deny').reason).toBe('under test');
  });
  it.each(['.env', 'a/b/.env'])('a confirm rule asks for %s', (file) => {
    expect(resolve([ask], file)).toMatchObject({ action: 'confirm', reason: 'under test' });
  });
  it('never turns a refusal into a question', () => {
    expect(resolve([ask, { group: 'group:fs', action: 'deny', reason: 'refused' }], '.env').action).toBe('deny');
  });
});


describe('an allow rule that outranks a confirmation keeps allowing', () => {
  const allow = { group: 'group:fs', action: 'allow', reason: 'trusted', priority: 100 };
  const ask = { group: 'group:fs', action: 'confirm', reason: 'ask', priority: 10, conditions: [{ type: 'path', value: '**/.env' }] };
  const resolve = (config: object, file: string) => new PolicyResolver({
    ...DEFAULT_POLICY_CONFIG, activeProfile: 'full', ...config,
  } as never).resolve('view_file', { args: { path: file }, provider: 'mine' });

  it.each(['.env', 'a/b/.env'])('by priority: %s', (file) => {
    expect(resolve({ globalRules: [ask, allow] }, file)).toMatchObject({ action: 'allow', reason: 'trusted' });
  });
  it('by level', () => {
    expect(resolve({ globalRules: [ask], providerRules: { mine: [allow] } }, 'a/.env'))
      .toMatchObject({ action: 'allow', reason: 'trusted', source: 'provider' });
  });
  it('but not one the confirmation outranks, and the level is named', () => {
    expect(resolve({ providerRules: { mine: [{ ...ask, priority: 200 }, allow] } }, 'a/b/.env'))
      .toMatchObject({ action: 'confirm', reason: 'ask', source: 'provider' });
  });
});
