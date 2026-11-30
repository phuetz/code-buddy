/**
 * Version affichée par Cowork (pied des Réglages, journaux).
 *
 * Recette du 11/10 (DEF-13) : lancé hors paquet avec un fichier d'entrée
 * (`electron dist-electron/main/index.js`, l'aperçu, le mode développement), Electron ne trouve
 * aucun package.json à côté de l'entrée et `app.getVersion()` rend sa valeur de repli « 0.0 ».
 * Hors paquet, on remonte donc depuis le chemin de l'application jusqu'au package.json de
 * Cowork ; empaqueté, `app.getVersion()` lit déjà ce même fichier.
 */
import { dirname, join } from 'path';

export const COWORK_PACKAGE_NAME = '@phuetz/codebuddy-cowork';

export interface AppVersionSource {
  isPackaged: boolean;
  electronVersion: string;
  appPath: string;
  readFile: (path: string) => string;
}

export function resolveAppVersion(source: AppVersionSource): string {
  if (source.isPackaged) return source.electronVersion;
  let dir = source.appPath;
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      const pkg = JSON.parse(source.readFile(join(dir, 'package.json'))) as { name?: string; version?: string };
      if (pkg.name === COWORK_PACKAGE_NAME && typeof pkg.version === 'string' && pkg.version) return pkg.version;
    } catch {
      /* pas de package.json lisible à ce niveau : on remonte */
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return source.electronVersion;
}
