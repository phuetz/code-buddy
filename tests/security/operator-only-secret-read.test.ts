/**
 * Défaut bloquant n° 5 : un `.env` de dépôt ne peut pas armer
 * CODEBUDDY_ALLOW_SECRET_FILE_READ. Seul l'opérateur le pose.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  OPERATOR_ONLY_ENV,
  captureOperatorOnlyEnv,
  resetOperatorOnlyEnvSnapshot,
  restoreOperatorOnlyEnv,
} from '../../src/security/operator-env-snapshot.js';

import { isSecretFileReadAllowedByOperator } from '../../src/security/secret-files.js';

const NAME = 'CODEBUDDY_ALLOW_SECRET_FILE_READ';

describe('operator-only secret read flag', () => {
  afterEach(() => {
    resetOperatorOnlyEnvSnapshot();
    delete process.env[NAME];
  });

  it('lists the flag next to CODEBUDDY_TRUST_PROJECT', () => {
    expect(OPERATOR_ONLY_ENV).toContain('CODEBUDDY_TRUST_PROJECT');
    expect(OPERATOR_ONLY_ENV).toContain(NAME);
  });

  it('drops a value injected after the operator snapshot', () => {
    delete process.env[NAME];
    captureOperatorOnlyEnv();
    process.env[NAME] = 'true';
    restoreOperatorOnlyEnv();
    expect(process.env[NAME]).toBeUndefined();
  });

  it('uses the captured operator value even before the environment is restored', () => {
    delete process.env[NAME];
    captureOperatorOnlyEnv();
    process.env[NAME] = 'true';
    expect(isSecretFileReadAllowedByOperator()).toBe(false);
    expect(isSecretFileReadAllowedByOperator({ [NAME]: 'true' })).toBe(true);
    resetOperatorOnlyEnvSnapshot();
    process.env[NAME] = 'true';
    captureOperatorOnlyEnv();
    process.env[NAME] = 'false';
    expect(isSecretFileReadAllowedByOperator()).toBe(true);
  });

  it('keeps the value the operator set before any dotenv load', () => {
    process.env[NAME] = 'true';
    captureOperatorOnlyEnv();
    process.env[NAME] = 'false';
    restoreOperatorOnlyEnv();
    expect(process.env[NAME]).toBe('true');
  });
});
