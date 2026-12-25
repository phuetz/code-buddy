/**
 * A declarative `deny` is a hard stop (evaluated before AUTO_CONFIRM and the
 * permission modes). Path rules compared the RAW argument the model passed:
 * `Edit(secrets/**)` denied `secrets/key.txt` but not `./secrets/key.txt`,
 * the absolute path or `src/../secrets/key.txt`; `Edit(/secrets/**)` (project
 * root form) denied only the absolute path. Equivalent spellings of a denied
 * path must all be denied.
 */
import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { explainDeclarativePermissionFromPermissions } from '../../src/security/declarative-rules.js';

const root = path.resolve(os.tmpdir(), 'cb-declarative-root');

function decide(rule: string, filePath: string): string {
  return explainDeclarativePermissionFromPermissions('Edit', { file_path: filePath }, { deny: [rule] }, root).decision;
}

describe('declarative deny rules match every spelling of the path', () => {
  it.each([
    'secrets/key.txt',
    './secrets/key.txt',
    path.join(root, 'secrets', 'key.txt'),
    'src/../secrets/key.txt',
  ])('Edit(secrets/**) denies %s', (filePath) => {
    expect(decide('Edit(secrets/**)', filePath)).toBe('deny');
  });

  it.each([
    'secrets/key.txt',
    './secrets/key.txt',
    path.join(root, 'secrets', 'key.txt'),
  ])('Edit(/secrets/**) denies %s', (filePath) => {
    expect(decide('Edit(/secrets/**)', filePath)).toBe('deny');
  });

  it.each(['src/a.ts', './src/secrets.ts', path.join(root, 'src', 'a.ts')])('leaves %s alone', (filePath) => {
    expect(decide('Edit(secrets/**)', filePath)).toBe('ask');
  });
});
