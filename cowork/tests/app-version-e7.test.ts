/**
 * Cowork E7 — recette du 11/10/2026, DEF-13 : le pied des Réglages affichait « v0.0 ».
 * Hors paquet, `app.getVersion()` rend « 0.0 » faute de package.json à côté de l'entrée.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COWORK_PACKAGE_NAME, resolveAppVersion } from '../src/main/app-version';

const coworkRoot = process.cwd();
const realVersion = (JSON.parse(fs.readFileSync(path.join(coworkRoot, 'package.json'), 'utf8')) as { name: string; version: string });
const readFile = (file: string) => fs.readFileSync(file, 'utf8');

describe('DEF-13 — version de Cowork', () => {
  it('le package.json lu est bien celui de Cowork', () => {
    expect(realVersion.name).toBe(COWORK_PACKAGE_NAME);
  });

  it('hors paquet, lancé depuis dist-electron/main : la version de Cowork, pas le « 0.0 » d’Electron', () => {
    const version = resolveAppVersion({ isPackaged: false, electronVersion: '0.0', appPath: path.join(coworkRoot, 'dist-electron', 'main'), readFile });
    expect(version).toBe(realVersion.version);
    expect(version).not.toBe('0.0');
  });

  it('empaqueté : la version d’Electron, qui lit déjà le package.json de l’application', () => {
    expect(resolveAppVersion({ isPackaged: true, electronVersion: '1.2.3', appPath: '/nulle/part', readFile })).toBe('1.2.3');
  });

  it('hors paquet sans package.json de Cowork en amont : repli sur la version d’Electron', () => {
    const version = resolveAppVersion({ isPackaged: false, electronVersion: '9.9.9', appPath: '/tmp/ailleurs/profond', readFile: () => { throw new Error('ENOENT'); } });
    expect(version).toBe('9.9.9');
  });

  it('ignore un package.json d’un autre projet sur le chemin', () => {
    const files: Record<string, string> = {
      [path.join('/a/b', 'package.json')]: JSON.stringify({ name: 'autre', version: '7.0.0' }),
      [path.join('/a', 'package.json')]: JSON.stringify({ name: COWORK_PACKAGE_NAME, version: '4.5.6' }),
    };
    const version = resolveAppVersion({ isPackaged: false, electronVersion: '0.0', appPath: '/a/b', readFile: (file) => { if (files[file]) return files[file]; throw new Error('ENOENT'); } });
    expect(version).toBe('4.5.6');
  });

  // Essai réel du 21/11, point 8 : les Réglages affichaient « v1.0.0 » alors que le paquet livré
  // était en 2.4.0-rc.1 ; Cowork se publie avec Code Buddy, sa version suit celle du paquet racine.
  it('porte la même version que le paquet Code Buddy livré', () => {
    const rootPackage = JSON.parse(fs.readFileSync(path.join(coworkRoot, '..', 'package.json'), 'utf8')) as { name: string; version: string };
    expect(rootPackage.name).toBe('@phuetz/code-buddy');
    expect(realVersion.version).toBe(rootPackage.version);
  });
});
