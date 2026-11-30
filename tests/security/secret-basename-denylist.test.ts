/**
 * Défaut bloquant n° 3 : la denylist universelle ignore quatre noms.
 * `.env.example` reste un modèle lisible.
 */
import { describe, expect, it } from 'vitest';
import {
  UNIVERSAL_SECRET_EXACT_BASENAMES,
  classifySecretPath,
  SECRET_SEARCH_EXCLUDE_GLOBS,
} from '../../src/security/secret-files.js';

const ADDED = ['auth.json', 'secret.yaml', 'secrets.yml', 'logins.json'] as const;

describe('universal secret basenames', () => {
  it('classifies the four missing names as secrets, wherever they sit', () => {
    for (const name of ADDED) {
      expect(UNIVERSAL_SECRET_EXACT_BASENAMES).toContain(name);
      expect(classifySecretPath(name).secret, name).toBe(true);
      expect(classifySecretPath(`/tmp/cb-probe/${name}`).secret, name).toBe(true);
    }
  });

  it('still classifies .env and id_rsa, and still allows .env.example', () => {
    expect(classifySecretPath('.env').secret).toBe(true);
    expect(classifySecretPath('id_rsa').secret).toBe(true);
    expect(classifySecretPath('.env.example').secret).toBe(false);
    expect(classifySecretPath('.env.sample').secret).toBe(false);
  });

  it('mirrors the four names in the search exclusion globs', () => {
    expect(SECRET_SEARCH_EXCLUDE_GLOBS).toEqual(expect.arrayContaining([
      '!auth.json',
      '!secret.yaml',
      '!secrets.yml',
      '!logins.json',
    ]));
  });
});
