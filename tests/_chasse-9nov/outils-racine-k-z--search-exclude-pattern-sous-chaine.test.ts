/**
 * Chasse aux bogues 2026-11-09 — search : exclude_pattern est décrit comme un
 * glob (« Glob pattern for files to exclude », schéma de l'outil) et passé à
 * ripgrep en `--glob !pattern` pour le texte, mais findFilesByPattern l'applique
 * en sous-chaîne (`relativePath.includes(excludePattern)`), src/tools/search.ts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SearchTool } from '../../src/tools/search.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('search files : exclude_pattern en glob', () => {
  let dir: string;
  let tool: SearchTool;

  beforeEach(() => {
    dir = makeTmpDir('cb-search-exclude-');
    fs.writeFileSync(path.join(dir, 'foo.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'foo.test.ts'), 'export const b = 2;\n');
    tool = new SearchTool();
    tool.setCurrentDirectory(dir);
  });

  afterEach(() => {
    removeTestDir(dir);
  });

  it('témoin : la recherche de fichiers atteint bien le filtre d’exclusion', async () => {
    const result = await tool.search('foo', { searchType: 'files', excludePattern: 'test' });
    expect(result.success).toBe(true);
    expect(result.output).toContain('foo.ts');
    expect(result.output).not.toContain('foo.test.ts');
  });

  it('un glob « *.test.ts » exclut foo.test.ts et garde foo.ts', async () => {
    const result = await tool.search('foo', { searchType: 'files', excludePattern: '*.test.ts' });
    expect(result.success).toBe(true);
    expect(result.output).toContain('foo.ts');
    expect(result.output).not.toContain('foo.test.ts');
  });
});
