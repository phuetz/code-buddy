/**
 * Chasse aux bogues du 2026-11-09 — zone integrations-divers — reproduction.
 *
 * Défaut affirmé : `restoreCheckpoint()` (src/undo/checkpoint-manager.ts:528)
 * crée d'abord un point « Before … ». Quand `currentIndex < length - 1`
 * (toujours vrai pour `redo()`, et pour une restauration vers un point plus
 * récent après une première restauration), `createCheckpoint()` coupe les points
 * situés après `currentIndex` et efface leurs fichiers (l.290-296) : la cible
 * part dans la coupe, la boucle saute ses fichiers absents (l.555) et le
 * résultat annonce `success: true` sans rien avoir restauré.
 *
 * Ce test affirme le comportement CORRECT : redo / restore réécrivent le
 * contenu de la cible et la cible reste dans la liste. Vrai disque (HOME et
 * dossier de travail jetables), aucun mock de fs. Il doit échouer sur le code actuel.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import {
  createCheckpointManager,
  type CheckpointManager,
} from '../../src/undo/checkpoint-manager.js';

describe('CheckpointManager — le point de sécurité ne doit pas détruire la cible', () => {
  let home: string;
  let workdir: string;
  let fichier: string;
  let manager: CheckpointManager;

  const ecrire = (contenu: string): void => fs.writeFileSync(fichier, contenu, 'utf8');
  const lire = (): string => fs.readFileSync(fichier, 'utf8');

  beforeEach(async () => {
    home = makeTmpDir('cb-chasse-undo-home-');
    workdir = makeTmpDir('cb-chasse-undo-work-');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    fichier = path.join(workdir, 'a.txt');

    manager = createCheckpointManager(workdir, { autoCheckpoint: false });
    await manager.waitUntilReady();

    ecrire('v1');
    await manager.createCheckpoint({ name: 'A', operation: 'test', files: [fichier] });
    ecrire('v2');
    await manager.createCheckpoint({ name: 'B', operation: 'test', files: [fichier] });
    ecrire('v3');
    await manager.createCheckpoint({ name: 'C', operation: 'test', files: [fichier] });
  });

  afterEach(() => {
    manager.dispose();
    vi.unstubAllEnvs();
    removeTestDir(workdir);
    removeTestDir(home);
  });

  it('redo() après undo() réécrit v3 et garde le point C', async () => {
    const undo = await manager.undo();
    expect(undo?.checkpoint.name).toBe('B');
    expect(lire()).toBe('v2');

    const redo = await manager.redo();
    expect(redo).not.toBeNull();

    // Un « Redo successful » doit avoir réellement réécrit la cible.
    expect({ success: redo!.success, contenu: lire() }).toEqual({ success: true, contenu: 'v3' });
    expect(redo!.restoredFiles).toContain('a.txt');
    expect(manager.getCheckpoints().map(c => c.name)).toContain('C');
  });

  it('restoreCheckpoint(A) puis restoreCheckpoint(B) réécrit v2 et garde le point B', async () => {
    const [a, b] = manager.getCheckpoints();
    expect(a?.name).toBe('A');
    expect(b?.name).toBe('B');

    const versA = await manager.restoreCheckpoint(a!, 'restore');
    expect(versA.success).toBe(true);
    expect(lire()).toBe('v1');

    const versB = await manager.restoreCheckpoint(b!, 'restore');

    expect({ success: versB.success, contenu: lire() }).toEqual({ success: true, contenu: 'v2' });
    expect(versB.restoredFiles).toContain('a.txt');
    expect(manager.getCheckpoints().map(c => c.name)).toContain('B');
  });
});
