/**
 * Chasse aux bugs 2026-11-09, zone contexte-mémoire.
 *
 * remember() remet la Map en RAM dans son état antérieur quand saveMemories
 * lève (src/memory/persistent-memory.ts, bloc try/catch autour de
 * `await this.saveMemories(scope)`). replace() et forget() modifient la Map
 * sur place puis sauvegardent sans retour arrière : l'opération est annoncée
 * en échec, mais la RAM garde la modification, et la sauvegarde suivante
 * l'écrit sur disque.
 *
 * Déclencheur : une relecture sous verrou refusée (puce écrite à la main à
 * côté d'une ligne non reconnue → MemoryPersistenceError « could not reload
 * … before save »), sans que le scope soit marqué dégradé.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PersistentMemoryManager } from '../../src/memory/persistent-memory.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('persistent memory — retour arrière quand la sauvegarde échoue', () => {
  let dir: string;
  let projectPath: string;
  let manager: PersistentMemoryManager;
  let cleanContent: string;

  beforeEach(async () => {
    dir = makeTmpDir('cb-chasse-replace-forget-');
    projectPath = path.join(dir, 'project.md');
    manager = new PersistentMemoryManager({
      projectMemoryPath: projectPath,
      userMemoryPath: path.join(dir, 'user.md'),
      autoCapture: false,
    });
    await manager.initialize();
    await manager.remember('db', 'postgres');
    cleanContent = fs.readFileSync(projectPath, 'utf8');
    expect(cleanContent).toContain('- **db**: postgres');
    // Une puce écrite à la main plus une ligne non reconnue : la relecture
    // sous verrou de saveMemories refuse le fichier.
    fs.appendFileSync(projectPath, '\n- hand note\nstray line\n');
  });

  afterEach(async () => {
    await manager.flushAccessMetadata();
    removeTestDir(dir);
  });

  it('témoin : remember() refusé laisse la valeur antérieure en RAM et sur disque', async () => {
    await expect(manager.remember('db', 'sqlite')).rejects.toThrow(/could not reload project memory before save/);
    expect.soft(manager.get('db', 'project')?.value).toBe('postgres');

    fs.writeFileSync(projectPath, cleanContent);
    await manager.remember('other', 'v');
    const disk = fs.readFileSync(projectPath, 'utf8');
    expect.soft(disk).toContain('- **db**: postgres');
    expect(disk).not.toContain('- **db**: sqlite');
  });

  it('replace() refusé laisse la valeur antérieure en RAM et la sauvegarde suivante ne l’écrit pas', async () => {
    await expect(manager.replace('db', 'sqlite')).rejects.toThrow(/could not reload project memory before save/);
    expect.soft(manager.get('db', 'project')?.value).toBe('postgres');

    fs.writeFileSync(projectPath, cleanContent);
    await manager.remember('other', 'v');
    const disk = fs.readFileSync(projectPath, 'utf8');
    expect.soft(disk).toContain('- **db**: postgres');
    expect(disk).not.toContain('- **db**: sqlite');
  });

  it('forget() refusé garde l’entrée en RAM et la sauvegarde suivante ne la supprime pas', async () => {
    await expect(manager.forget('db')).rejects.toThrow(/could not reload project memory before save/);
    expect.soft(manager.get('db', 'project')?.value).toBe('postgres');

    fs.writeFileSync(projectPath, cleanContent);
    await manager.remember('other', 'v');
    const disk = fs.readFileSync(projectPath, 'utf8');
    expect.soft(disk).toContain('- **db**: postgres');
  });
});
