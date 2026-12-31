// Launch admission also runs while loading configuration. Keep it independent
// of the logger, command validation, tool initialization and sandbox detection.
import fs from 'node:fs';
import path from 'node:path';
import { getCodeBuddyPath } from '../utils/codebuddy-home.js';
import { realPathOf } from './protected-project-paths.js';

/** Racines qui contiennent les skills importés (le dossier par défaut, plus l'environnement). */
export function importedSkillRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [getCodeBuddyPath('skills')];
  for (const extra of (env.CODEBUDDY_IMPORTED_SKILL_ROOTS ?? '').split(path.delimiter)) {
    if (extra.trim()) roots.push(path.resolve(extra.trim()));
  }
  const out = new Set<string>();
  for (const r of roots) {
    out.add(path.resolve(r));
    // La seconde forme développe un nom court Windows (RUNNER~1) : les commandes sont comparées sous elle.
    for (const real of [fs.realpathSync, realPathOf]) {
      try {
        out.add(real(r));
      } catch { /* racine absente */ }
    }
  }
  return [...out];
}
