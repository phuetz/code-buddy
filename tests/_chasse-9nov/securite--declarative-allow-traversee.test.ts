/**
 * Chasse aux bogues du 9/11 — zone sécurité.
 *
 * Une règle `allow` déclarative de chemin (`Edit(src/**)`) ne doit couvrir que
 * les chemins qui, résolus contre la racine du projet, sont sous `src/`. Les
 * règles `deny` comparent déjà la forme canonique (declarative-rules-path-forms
 * .test.ts) ; les règles `allow` comparaient l'argument brut, si bien que
 * `src/../package.json` était approuvé d'office.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPermissionsCache,
  explainDeclarativePermissionFromPermissions,
} from '../../src/security/declarative-rules.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

trustProjectFixtures();

const root = path.resolve(os.tmpdir(), 'cb-declarative-allow-root');
const traversals = [
  'src/../package.json',
  'src/../.github/workflows/ci.yml',
  'src/../../../home/x/.bashrc',
];

function decide(filePath: string): string {
  return explainDeclarativePermissionFromPermissions(
    'Edit', { file_path: filePath }, { allow: ['Edit(src/**)'] }, root,
  ).decision;
}

describe('a declarative allow path rule only covers paths that resolve under it', () => {
  it('still allows a plain path under src/ (témoin)', () => {
    expect(decide('src/a.ts')).toBe('allow');
  });

  it.each(traversals)('Edit(src/**) does not auto-allow %s', (filePath) => {
    expect(decide(filePath)).toBe('ask');
  });
});

describe('ConfirmationService wiring (text-editor passes the raw path)', () => {
  let projectRoot: string;
  let service: ConfirmationService;

  beforeEach(() => {
    projectRoot = makeTmpDir('cb-chasse-allow-');
    fs.mkdirSync(path.join(projectRoot, '.codebuddy'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, '.codebuddy', 'settings.json'),
      JSON.stringify({ permissions: { allow: ['Edit(src/**)'] } }),
    );
    clearPermissionsCache();
    resetPermissionModeManager();
    (ConfirmationService as unknown as { instance: ConfirmationService | undefined }).instance = undefined;
    service = ConfirmationService.getInstance();
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', '');
    vi.stubEnv('CODEBUDDY_RISK_LEVEL', '');
    vi.stubEnv('CODEBUDDY_SELF_IMPROVEMENT', '');
  });

  afterEach(() => {
    service.dispose();
    (ConfirmationService as unknown as { instance: ConfirmationService | undefined }).instance = undefined;
    clearPermissionsCache();
    resetPermissionModeManager();
    vi.unstubAllEnvs();
    removeTestDir(projectRoot);
  });

  function confirm(filename: string) {
    return service.requestConfirmation(
      { operation: 'Edit file', filename, detail: { cwd: projectRoot } },
      'file',
    );
  }

  it('auto-confirms an edit under src/ through the declarative allow (témoin)', async () => {
    const result = await confirm('src/a.ts');
    expect(result.confirmed).toBe(true);
  });

  it('refuses src/../package.json in headless when no allow rule matches (témoin : seule la règle approuve)', async () => {
    fs.writeFileSync(
      path.join(projectRoot, '.codebuddy', 'settings.json'),
      JSON.stringify({ permissions: { allow: ['Edit(docs/**)'] } }),
    );
    clearPermissionsCache();
    const result = await confirm('src/../package.json');
    expect(result.confirmed).toBe(false);
  });

  it('does not auto-confirm src/../package.json', async () => {
    const result = await confirm('src/../package.json');
    expect(result.confirmed).toBe(false);
  });
});
