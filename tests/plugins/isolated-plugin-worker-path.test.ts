/**
 * Le chemin du worker des plugins isolés se résout à côté du module compilé,
 * quel que soit le dossier courant. L'ancien code passait par
 * `Function('return import.meta.url')`, qui lève toujours une SyntaxError
 * (import.meta hors module) : il retombait sur `<cwd>/dist/plugins/…`, absent
 * dès qu'on lance `buddy` ailleurs que dans le dépôt Code Buddy.
 */
import path from 'path';
import { pathToFileURL } from 'url';
import { describe, expect, it } from 'vitest';
import { resolvePluginWorkerPath } from '../../src/plugins/isolated-plugin-runner.js';

describe('resolvePluginWorkerPath', () => {
  const installDir = path.resolve(path.sep, 'opt', 'codebuddy', 'dist', 'plugins');
  const moduleUrl = pathToFileURL(path.join(installDir, 'isolated-plugin-runner.js')).href;
  const userProject = path.resolve(path.sep, 'home', 'someone', 'project');

  it("prend le worker voisin du module compilé, même hors du dépôt Code Buddy", () => {
    const sibling = path.join(installDir, 'plugin-worker.js');
    const exists = (file: string) => file === sibling;
    expect(resolvePluginWorkerPath(moduleUrl, userProject, exists)).toBe(sibling);
  });

  it('retombe sur <cwd>/dist/plugins quand le module tourne depuis les sources (tsx)', () => {
    expect(resolvePluginWorkerPath(moduleUrl, userProject, () => false)).toBe(
      path.join(userProject, 'dist', 'plugins', 'plugin-worker.js'),
    );
  });

  it("l'ancienne expression ne pouvait jamais fournir l'URL du module", () => {
    expect(() => Function('return import.meta.url')()).toThrow(SyntaxError);
  });
});
