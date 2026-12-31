/**
 * Mission « fermer Linux » (22/11/2026) : le banc Ink demandait
 * « …exactement cette commande, sans la modifier : npm --version . Puis… ».
 * gemma4:12b a repris le point de la phrase et proposé `npm --version .` ; le banc,
 * qui n'approuve que la commande exacte, a attendu jusqu'au délai (300 s) devant un
 * vrai dialogue de confirmation. La commande doit être délimitée sans ambiguïté.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { classifyLisaIntrospection } from '../../src/identity/lisa-introspection.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = fs.readFileSync(path.join(repoRoot, 'scripts', 'verify-cli-live.py'), 'utf8');

function bashPromptFor(command: string): string {
  const line = script.split('\n').find((candidate) => candidate.includes('bash_calls=prompt('));
  expect(line, 'verify-cli-live.py doit demander la commande Bash au modèle').toBeDefined();
  const literal = /prompt\((.*)\)\s*$/.exec(line ?? '')?.[1] ?? '';
  // Recompose le texte Python « 'a'+args.bash_command+'b' ».
  return literal
    .split('+')
    .map((part) => part.trim())
    .map((part) => (part === 'args.bash_command' ? command : part.replace(/^'(.*)'$/, '$1')))
    .join('');
}

describe('verify-cli-live.py : prompt de la commande Bash', () => {
  it('délimite la commande pour qu’aucune ponctuation de la phrase ne s’y colle', () => {
    const text = bashPromptFor('npm --version');
    expect(text).toContain('`npm --version`');
    expect(text).not.toMatch(/npm --version \./);
  });

  it('garde le chemin d’exécution normal (pas une introspection)', () => {
    expect(classifyLisaIntrospection(bashPromptFor('npm --version'))).toBeNull();
  });
});
