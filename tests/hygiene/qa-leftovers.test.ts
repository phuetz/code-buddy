import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatLeftovers, leftoverEntries, listTopLevelEntries } from './qa-leftovers.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('garde C3 des restes dans _qa/', () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) removeTestDir(dir); dir = undefined; });

  it('ne signale que les entrées apparues pendant la suite, vides comprises', () => {
    dir = makeTmpDir('qa-leftovers-');
    const qa = path.join(dir, '_qa');
    expect(listTopLevelEntries(qa)).toEqual([]);
    fs.mkdirSync(path.join(qa, 'mission', 'home'), { recursive: true });
    const before = listTopLevelEntries(qa);
    fs.mkdirSync(path.join(qa, 'gk10', 'home'), { recursive: true });
    fs.writeFileSync(path.join(qa, 'trace.json'), '{}');
    fs.mkdirSync(path.join(qa, 'mission', 'nouveau'));
    expect(leftoverEntries(before, listTopLevelEntries(qa))).toEqual(['gk10', 'trace.json']);
    expect(formatLeftovers(qa, ['gk10'])).toContain(path.join(qa, 'gk10'));
  });

  it('est déclarée dans la configuration de Vitest', () => {
    const config = fs.readFileSync('vitest.config.ts', 'utf8');
    expect(config).toContain("'./tests/hygiene/no-qa-leftovers-global-setup.ts'");
  });
});
