/**
 * Public source name guard. Set CODEBUDDY_EXCLUDED_NAMES to a comma/newline-separated
 * list, or CODEBUDDY_EXCLUDED_NAMES_FILE to an untracked UTF-8 file with one name
 * per line. Without either, the public package author supplies names, as in CI
 * (which writes an untracked list derived from package.json's author metadata).
 * The contributor's own `git config user.name` is never a default source: a
 * common word or the mascot's first name would turn the suite red for them.
 * Missing names fail the test instead of silently disabling the guard.
 * The exclusion list itself must never be committed to the public repository.
 */
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readTrackedTextFile, trackedTextFiles } from '../helpers/tracked-text-files.js';

const root = fileURLToPath(new URL('../../', import.meta.url));

function explicitNames(raw: string): string[] {
  return [...new Set(raw.split(/[,;\r\n]+/u).map((name) => name.trim()).filter(Boolean))];
}

function gitIdentityNames(raw: string): string[] {
  const identity = raw.trim();
  if (!identity) return [];
  const words = identity.split(/\s+/u);
  const first = words[0] ?? '';
  const generic = new Set(['code', 'buddy', 'dev', 'developer', 'bot', 'github', 'actions', 'test', 'user', 'utilisateur']);
  // Preserve the full identity. Add its first name only when it is not a
  // common account label, so identities such as "Le Dev" do not match prose.
  if (identity.length < 4 || (words.length === 1 && generic.has(first.toLowerCase()))) return [];
  return words.length > 1 && first.length >= 4 && !generic.has(first.toLowerCase())
    ? [identity, first]
    : [identity];
}

function configuredNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const explicit = env.CODEBUDDY_EXCLUDED_NAMES;
  const file = env.CODEBUDDY_EXCLUDED_NAMES_FILE;
  if (explicit !== undefined || file !== undefined) {
    return explicitNames([explicit ?? '', file ? readFileSync(file, 'utf8') : ''].join('\n'));
  }
  const { author } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    author?: string | { name?: string };
  };
  const authorName = typeof author === 'string' ? author.replace(/\s*<[^>]*>.*$/u, '') : author?.name ?? '';
  return gitIdentityNames(authorName);
}

function escaped(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function foundNames(content: string, names: string[]): string[] {
  return names.filter((name) =>
    new RegExp(`(?<![\\p{L}\\p{N}_])${escaped(name)}(?![\\p{L}\\p{N}_])`, 'iu').test(content)
  );
}

function sourceFiles(directory = root): string[] {
  return trackedTextFiles(directory, ['src/', 'cowork/src/'])
    .filter((path) => /\.(?:ts|tsx|js|jsx|json|md)$/u.test(path));
}

describe('noms personnels hors du code public', () => {
  it('scans source files even without Git metadata', () => {
    const directory = mkdtempSync(join(tmpdir(), 'public-name-archive-'));
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = dirname(directory);
    try {
      mkdirSync(join(directory, 'src'));
      mkdirSync(join(directory, 'cowork/src'), { recursive: true });
      writeFileSync(join(directory, 'src/example.ts'), 'export const value = 1;');
      writeFileSync(join(directory, 'src/ignored.txt'), 'ignored');
      writeFileSync(join(directory, 'cowork/src/example.tsx'), 'export const view = null;');
      expect(sourceFiles(directory).sort()).toEqual(['cowork/src/example.tsx', 'src/example.ts']);
    } finally {
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('lit la liste explicite sans dépendre de l’identité Git', () => {
    expect(configuredNames({ CODEBUDDY_EXCLUDED_NAMES: 'NomTemoin, AutreNom' } as NodeJS.ProcessEnv))
      .toEqual(['NomTemoin', 'AutreNom']);
    expect(foundNames('Bonjour NomTemoin, bienvenue.', ['NomTemoin'])).toEqual(['NomTemoin']);
    expect(foundNames('prefixeNomTemoin', ['NomTemoin'])).toEqual([]);
    expect(gitIdentityNames('Le Dev')).toEqual(['Le Dev']);
    expect(gitIdentityNames('NomTemoin FAMILLE')).toEqual(['NomTemoin FAMILLE', 'NomTemoin']);
    expect(gitIdentityNames('t')).toEqual([]);
    expect(gitIdentityNames('bot')).toEqual([]);
    expect(gitIdentityNames('developer')).toEqual([]);
    expect(gitIdentityNames('NomTemoin')).toEqual(['NomTemoin']);
  });

  it('ne laisse aucun nom exclu dans src/ ou cowork/src/', () => {
    const names = configuredNames();
    expect(names.length, 'Configure CODEBUDDY_EXCLUDED_NAMES_FILE, CODEBUDDY_EXCLUDED_NAMES, or package.json author').toBeGreaterThan(0);
    const violations = sourceFiles().flatMap((path) => {
      const content = readTrackedTextFile(join(root, path));
      const matches = foundNames(content, names);
      return matches.length ? [`${path}: ${matches.join(', ')}`] : [];
    });
    expect(violations, 'Noms personnels dans le code public').toEqual([]);
  });
});
