/**
 * CODEBUDDY_ALLOW_SECRET_FILE_READ ne compte que s'il vient de l'opérateur.
 * Une valeur posée après la capture, ou déclarée par un .env, est ignorée.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  captureOperatorOnlyEnv,
  resetOperatorOnlyEnvSnapshot,
} from '../../src/security/operator-env-snapshot.js';
import { isSecretFileReadAllowedByOperator } from '../../src/security/secret-files.js';

const FLAG = 'CODEBUDDY_ALLOW_SECRET_FILE_READ';

describe('secret read follows the operator snapshot', () => {
  const previous = process.env[FLAG];
  let dir = '';
  const cwd = process.cwd();

  afterEach(() => {
    resetOperatorOnlyEnvSnapshot();
    if (previous === undefined) delete process.env[FLAG];
    else process.env[FLAG] = previous;
    if (process.cwd() !== cwd) process.chdir(cwd);
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = '';
    }
  });

  it('ignores a value injected after the operator snapshot', () => {
    resetOperatorOnlyEnvSnapshot();
    delete process.env[FLAG];
    captureOperatorOnlyEnv();
    process.env[FLAG] = 'true';
    expect(isSecretFileReadAllowedByOperator()).toBe(false);
  });

  it('ignores a library .env that declares the flag when no snapshot exists', () => {
    resetOperatorOnlyEnvSnapshot();
    dir = mkdtempSync(join(tmpdir(), 'secret-read-env-'));
    writeFileSync(join(dir, '.env'), `${FLAG}=true\n`);
    process.chdir(dir);
    process.env[FLAG] = 'true';
    expect(isSecretFileReadAllowedByOperator()).toBe(false);
  });

  it('keeps an operator value captured before any file is loaded', () => {
    resetOperatorOnlyEnvSnapshot();
    process.env[FLAG] = 'true';
    captureOperatorOnlyEnv();
    process.env[FLAG] = 'false';
    expect(isSecretFileReadAllowedByOperator()).toBe(true);
  });
});
