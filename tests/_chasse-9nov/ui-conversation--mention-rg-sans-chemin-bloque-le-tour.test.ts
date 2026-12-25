import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { processMentions } from '../../src/input/context-mentions.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe.skipIf(spawnSync('rg', ['--version']).status !== 0)('mentions dans le dossier du projet', () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = makeTmpDir('mention-rg-');
    mkdirSync(path.join(projectRoot, 'src'));
    writeFileSync(path.join(projectRoot, 'src', 'ma-classe.ts'), 'export class MaClasse {}\n// TODO verifier\n');
  });

  afterEach(() => removeTestDir(projectRoot));

  it.each([
    ['symbol', '@symbol:MaClasse'],
    ['search', "@search:'TODO'"],
  ])('%s retrouve le fichier du projet depuis un autre dossier courant', async (type, mention) => {
    const { contextBlocks } = await processMentions(mention, { projectRoot });
    const block = contextBlocks.find(item => item.type === type);
    expect(block?.content).toMatch(/src[/\\]ma-classe\.ts/);
  });
});
