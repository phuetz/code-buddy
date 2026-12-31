import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { repoFiles } from './repo-files.js';

it('conserve les chemins relatifs de Git pour le périmètre racine d’une archive', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'repo-files-archive-'));
  try {
    mkdirSync(path.join(root, 'docs'));
    mkdirSync(path.join(root, 'site'));
    writeFileSync(path.join(root, 'docs', 'notice.md'), 'Fixture synthétique.');
    writeFileSync(path.join(root, 'site', 'retired-capture.png'), 'Fixture synthétique.');

    const files = repoFiles(root, '.');

    // La garde des captures compare ces chemins aux chemins suivis par Git.
    expect(new Set(files).has('site/retired-capture.png')).toBe(true);
    expect(files).toEqual(['docs/notice.md', 'site/retired-capture.png']);
    expect(repoFiles(root, 'docs')).toEqual(['docs/notice.md']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
