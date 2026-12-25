/**
 * Défaut bloquant n° 4 : un glob `.env*` / `*.env` ou un nom secret passé
 * par `git show HEAD:…` ne doit pas être accepté hors d'une racine
 * d'identifiants. `.env.example` reste autorisé.
 */
import { describe, expect, it } from 'vitest';
import { validateCommand } from '../../src/tools/bash/command-validator.js';

const MUST_BLOCK = [
  'cat .env*',
  'cat *.env',
  'cat secret.yaml',
  'cat /no/such/cb-probe/secret.yaml',
  'cat auth.json',
  'cat secrets.yml',
  'cat logins.json',
  'git show HEAD:secret.yaml',
  'git show HEAD:dir/auth.json',
] as const;

describe('bash validator secret tokens', () => {
  it.each(MUST_BLOCK)('blocks %s', (command) => {
    const result = validateCommand(command);
    expect(result.valid, result.reason ?? command).toBe(false);
    expect(result.reason ?? '').toContain('credential/secret');
  });

  it('still blocks a plain .env read', () => {
    expect(validateCommand('cat .env').valid).toBe(false);
  });

  it('does not block .env.example, including the scaffolding copy', () => {
    expect(validateCommand('cat .env.example').valid).toBe(true);
    expect(validateCommand('cp .env.example .env').valid).toBe(true);
    expect(validateCommand('git show HEAD:.env.example').valid).toBe(true);
  });
});
